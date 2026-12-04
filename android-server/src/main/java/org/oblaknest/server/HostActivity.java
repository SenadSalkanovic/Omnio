package org.oblaknest.server;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.os.storage.StorageManager;
import android.text.InputType;
import android.util.AtomicFile;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;

public final class HostActivity extends Activity {
    private static final int PICK_CERT = 1;
    private static final int NOTIFICATIONS = 2;
    private static final int PICK_STORAGE = 3;
    private static final int SHARED_STORAGE = 4;
    private final Handler timer = new Handler(Looper.getMainLooper());
    private LinearLayout content;
    private EditText username;
    private EditText password;
    private TextView title;
    private TextView storage;
    private TextView status;
    private Button pickStorage;
    private Button settingsButton;
    private TextView details;
    private TextView network;
    private Button toggle;
    private Button admin;
    private Button gallery;
    private Button cert;
    private Button removeCert;
    private Button models;
    private HostService.Phase lastPhase;
    private String lastDetail;

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            if (lastPhase != HostService.phase || !HostService.detail.equals(lastDetail)) render();
            timer.postDelayed(this, 250);
        }
    };

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(28), dp(24), dp(24));
        content.setFocusableInTouchMode(true);
        scroll.addView(content);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                var safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        setContentView(scroll);

        title = text("", 32, 0);
        title.setAccessibilityHeading(true);
        text("Host your Photos and Drive on this phone.", 16, 5);
        status = text("", 20, 28);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        details = text("", 14, 6);
        details.setTextIsSelectable(true);
        toggle = button("Start server", this::toggle);
        boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        toggle.setBackgroundTintList(ColorStateList.valueOf(dark ? 0xFFF2F2F2 : 0xFF202020));
        toggle.setTextColor(dark ? 0xFF171717 : 0xFFFFFFFF);
        admin = button("Open Administration", () -> open(HostSettings.adminUrl(this)));
        gallery = button("Open Gallery", () -> open(HostSettings.apiUrl(this)));

        text("Administration", 20, 26).setAccessibilityHeading(true);
        username = field("Admin username", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        password = field("Admin password", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        password.setSaveEnabled(false);
        var settings = HostSettings.prefs(this);
        username.setText(settings.getString("username", "admin"));
        password.setText(settings.getString("password", ""));

        text("Library storage", 20, 26).setAccessibilityHeading(true);
        storage = text("", 15, 5);
        storage.setTextIsSelectable(true);
        pickStorage = button("Choose storage directory", this::chooseStorage);
        settingsButton = button("Server settings", this::editSettings);

        text("Network access", 20, 26).setAccessibilityHeading(true);
        network = text("", 15, 5);
        network.setTextIsSelectable(true);
        cert = button("Choose HTTPS certificate", this::pickCertificate);
        removeCert = button("Remove HTTPS certificate", this::removeCertificate);

        text("Photo search", 20, 26).setAccessibilityHeading(true);
        text("Download about 227 MB of optional models for photo content search and face grouping.", 15, 5);
        models = button("Download search models", () -> start(HostService.MODELS));
        content.requestFocus();
        render();
    }

    @Override protected void onResume() {
        super.onResume();
        render();
        timer.post(refresh);
    }

    @Override protected void onPause() {
        timer.removeCallbacks(refresh);
        super.onPause();
    }

    private void toggle() {
        switch (HostService.phase) {
            case STARTING, RUNNING, DOWNLOADING -> startService(new Intent(this, HostService.class).setAction(HostService.STOP));
            case STOPPED, FAILED -> {
                String name = username.getText().toString().trim();
                String secret = password.getText().toString();
                if (name.isEmpty() || name.length() > 64) {
                    username.setError("Enter an admin username up to 64 characters.");
                    return;
                }
                if (secret.length() < 12 || secret.getBytes(StandardCharsets.UTF_8).length > 72) {
                    password.setError("Use at least 12 characters and no more than 72 UTF-8 bytes.");
                    return;
                }
                if (!HostSettings.prefs(this).edit().putString("username", name).putString("password", secret).commit()) {
                    toast("Could not save server settings.");
                    return;
                }
                start(null);
            }
            default -> { }
        }
    }

    private void start(String action) {
        startForegroundService(new Intent(this, HostService.class).setAction(action));
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                && !HostSettings.prefs(this).getBoolean("askedNotifications", false)) {
            HostSettings.prefs(this).edit().putBoolean("askedNotifications", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS);
        }
    }

    private void render() {
        lastPhase = HostService.phase;
        lastDetail = HostService.detail;
        boolean idle = lastPhase == HostService.Phase.STOPPED || lastPhase == HostService.Phase.FAILED;
        boolean running = lastPhase == HostService.Phase.RUNNING;
        title.setText(HostSettings.title(this));
        String directory = HostSettings.prefs(this).getString("DATA_ROOT", "");
        storage.setText(directory.isEmpty() ? "Private app storage" : directory);
        pickStorage.setEnabled(idle);
        settingsButton.setEnabled(idle);
        status.setText(switch (lastPhase) {
            case STOPPED -> "Server stopped";
            case STARTING -> "Starting server…";
            case RUNNING -> "Server running";
            case DOWNLOADING -> "Downloading search models…";
            case STOPPING -> "Stopping server…";
            case FAILED -> "Server error";
        });
        details.setText(running ? HostSettings.apiUrl(this) : lastDetail);
        details.setVisibility(details.length() == 0 ? View.GONE : View.VISIBLE);
        toggle.setText(idle ? "Start server" : "Stop");
        toggle.setEnabled(lastPhase != HostService.Phase.STOPPING);
        admin.setEnabled(running);
        gallery.setEnabled(running);
        username.setEnabled(idle);
        password.setEnabled(idle);
        cert.setEnabled(idle);
        removeCert.setEnabled(idle);
        models.setEnabled(idle);

        boolean hasCert = HostService.certificate(this).isFile();
        removeCert.setVisibility(hasCert ? View.VISIBLE : View.GONE);
        network.setText(hasCert ? networkAddress() :
                "Gallery is available on this phone. To connect other devices over HTTPS, choose a PEM file containing the certificate chain and its private key.");
    }

    @SuppressWarnings("deprecation")
    private void pickCertificate() {
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE);
        startActivityForResult(picker, PICK_CERT);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent result) {
        super.onActivityResult(requestCode, resultCode, result);
        if (requestCode == SHARED_STORAGE) {
            if (Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager()) openStoragePicker();
            return;
        }
        if (requestCode == PICK_STORAGE) {
            if (resultCode == RESULT_OK && result != null && result.getData() != null) {
                try {
                    selectStorage(pathForTree(result.getData()));
                } catch (IOException error) {
                    toast(error.getMessage());
                }
            }
            return;
        }
        if (requestCode != PICK_CERT || resultCode != RESULT_OK || result == null || result.getData() == null) return;
        try (var input = getContentResolver().openInputStream(result.getData())) {
            if (input == null) throw new IOException("Could not read the file.");
            byte[] copy = new byte[65537];
            int length = 0;
            while (length < copy.length) {
                int read = input.read(copy, length, copy.length - length);
                if (read < 0) break;
                length += read;
            }
            if (length == copy.length) throw new IOException("The PEM file must be at most 64 KiB.");
            String pem = new String(copy, 0, length, StandardCharsets.US_ASCII);
            if (!pem.contains("-----BEGIN CERTIFICATE-----") ||
                    !pem.matches("(?s).*-----BEGIN (RSA |EC )?PRIVATE KEY-----.*")) {
                throw new IOException("Choose a PEM file with a certificate and unencrypted private key.");
            }
            var atomic = new AtomicFile(HostService.certificate(this));
            FileOutputStream output = atomic.startWrite();
            try {
                output.write(copy, 0, length);
                atomic.finishWrite(output);
            } catch (IOException error) {
                atomic.failWrite(output);
                throw error;
            }
        } catch (IOException error) {
            toast(error.getMessage());
        }
        render();
    }

    private String networkAddress() {
        try (var input = new java.io.FileInputStream(HostService.certificate(this))) {
            var certificate = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(input);
            Collection<List<?>> names = certificate.getSubjectAlternativeNames();
            if (names != null) {
                for (List<?> name : names) {
                    if (Integer.valueOf(2).equals(name.get(0)) && !name.get(1).toString().startsWith("*.")) {
                        return "https://" + name.get(1) + ":4443";
                    }
                    if (Integer.valueOf(7).equals(name.get(0))) {
                        String ip = name.get(1).toString();
                        return "https://" + (ip.contains(":") ? "[" + ip + "]" : ip) + ":4443";
                    }
                }
            }
        } catch (Exception ignored) {
            // The HTTPS listener reports full certificate errors when started.
        }
        return "HTTPS on port 4443 using the hostname in your certificate.";
    }

    private void removeCertificate() {
        new AtomicFile(HostService.certificate(this)).delete();
        render();
    }

    private void open(String address) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(address)));
        } catch (ActivityNotFoundException error) {
            toast("Open " + address + " in your browser.");
        }
    }

    private void editSettings() {
        var scroll = new ScrollView(this);
        var form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(24), dp(12), dp(24), dp(16));
        scroll.addView(form);

        var fields = new LinkedHashMap<String, EditText>();
        var values = HostSettings.options(this);
        for (String[] option : HostSettings.OPTIONS) {
            String key = option[0];
            var label = new TextView(this);
            label.setPadding(0, dp(12), 0, 0);
            label.setText(key + "\n" + option[2]);
            form.addView(label);
            var input = new EditText(this);
            input.setId(View.generateViewId());
            input.setSingleLine();
            input.setInputType(key.equals("JWT_SECRET") ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD :
                    key.endsWith("_PORT") ? InputType.TYPE_CLASS_NUMBER : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
            input.setSaveEnabled(false);
            input.setText(values.get(key));
            label.setLabelFor(input.getId());
            form.addView(input);
            fields.put(key, input);
        }
        var error = new TextView(this);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        form.addView(error);
        var dialog = new AlertDialog.Builder(this).setTitle("Server settings").setView(scroll)
                .setNegativeButton("Cancel", null).setPositiveButton("Save", null).create();
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            fields.forEach((key, field) -> values.put(key, field.getText().toString().trim()));
            try {
                HostSettings.validate(values);
                var edit = HostSettings.prefs(this).edit();
                values.forEach(edit::putString);
                if (!edit.commit()) throw new IOException("Could not save server settings.");
                dialog.dismiss();
                render();
            } catch (IOException failure) {
                error.setText(failure.getMessage());
                scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
            }
        });
    }

    private void chooseStorage() {
        var labels = new ArrayList<String>();
        var folders = new ArrayList<File>();
        labels.add("Private app storage");
        folders.add(null);
        for (File root : getExternalFilesDirs(null)) {
            if (root == null) continue;
            File folder = new File(root, "library");
            labels.add(folder.getPath());
            folders.add(folder);
        }
        labels.add("Browse phone storage or SD card…");
        new AlertDialog.Builder(this).setTitle("Choose storage directory")
                .setItems(labels.toArray(new String[0]), (dialog, selected) -> {
                    if (selected == folders.size()) {
                        browseStorage();
                        return;
                    }
                    File folder = folders.get(selected);
                    if (folder != null && !folder.mkdirs() && !folder.isDirectory()) {
                        toast("Could not create the library folder.");
                        return;
                    }
                    try {
                        selectStorage(folder);
                    } catch (IOException failure) {
                        toast(failure.getMessage());
                    }
                }).show();
    }

    @SuppressWarnings("deprecation")
    private void browseStorage() {
        if (Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
            new AlertDialog.Builder(this).setTitle("Access shared storage")
                    .setMessage("Android requires all-files access for the server to open its database and files directly in shared storage.")
                    .setNegativeButton("Cancel", null)
                    .setPositiveButton("Android settings", (dialog, which) -> startActivityForResult(
                            new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:" + getPackageName())), SHARED_STORAGE))
                    .show();
        } else if (Build.VERSION.SDK_INT == 29 && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, SHARED_STORAGE);
        } else {
            openStoragePicker();
        }
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(code, permissions, grants);
        if (code == SHARED_STORAGE && grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) openStoragePicker();
    }

    @SuppressWarnings("deprecation")
    private void openStoragePicker() {
        startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_STORAGE);
    }

    private File pathForTree(Uri uri) throws IOException {
        if (!"com.android.externalstorage.documents".equals(uri.getAuthority())) {
            throw new IOException("Choose a local folder under phone storage or an SD card.");
        }
        String id = DocumentsContract.getTreeDocumentId(uri);
        int colon = id.indexOf(':');
        if (colon < 0 || colon == id.length() - 1) throw new IOException("Choose a folder inside the storage volume.");
        String volumeId = id.substring(0, colon);
        for (var volume : getSystemService(StorageManager.class).getStorageVolumes()) {
            if (!(volume.isPrimary() ? "primary" : String.valueOf(volume.getUuid())).equalsIgnoreCase(volumeId)) continue;
            File root = Build.VERSION.SDK_INT >= 30 ? volume.getDirectory() :
                    volume.isPrimary() ? Environment.getExternalStorageDirectory() : null;
            if (root != null) return new File(root, id.substring(colon + 1));
        }
        throw new IOException("The selected storage volume is unavailable.");
    }

    private void selectStorage(File folder) throws IOException {
        String path = folder == null ? "" : HostSettings.checkedDirectory(this, folder).getPath();
        var prefs = HostSettings.prefs(this);
        if (path.equals(prefs.getString("DATA_ROOT", ""))) return;
        String display = path.isEmpty() ? HostSettings.privateData(this).getPath() : path;
        new AlertDialog.Builder(this).setTitle("Switch library directory")
                .setMessage("The server will open or create a library in " + display + ". Files in your previous directory stay there.")
                .setNegativeButton("Cancel", null).setPositiveButton("Use directory", (dialog, which) -> {
                    if (!prefs.edit().putString("DATA_ROOT", path).commit()) toast("Could not save the selected directory.");
                    render();
                }).show();
    }

    private EditText field(String label, int type) {
        TextView caption = text(label, 15, 10);
        EditText field = new EditText(this);
        field.setId(View.generateViewId());
        field.setSingleLine();
        field.setInputType(type);
        caption.setLabelFor(field.getId());
        content.addView(field);
        return field;
    }

    private TextView text(String value, int size, int margin) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        var params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(margin);
        content.addView(view, params);
        return view;
    }

    private Button button(String label, Runnable action) {
        Button view = new Button(this);
        view.setText(label);
        view.setAllCaps(false);
        view.setMinHeight(dp(48));
        view.setOnClickListener(clicked -> action.run());
        content.addView(view, new LinearLayout.LayoutParams(-1, -2));
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }
}
