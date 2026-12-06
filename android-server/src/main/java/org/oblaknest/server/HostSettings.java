package org.oblaknest.server;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.storage.StorageManager;
import android.os.Environment;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

final class HostSettings {
    static final String DEFAULT_NAME = "Omnio";
    static final String[][] OPTIONS = {
        {"APP_NAME", DEFAULT_NAME, "Display name"},
        {"APP_ICON", "", "Absolute path to a PNG or SVG for the hosted Gallery"},
        {"NODE_ENV", "production", "production or development"},
        {"API_HOST", "127.0.0.1", "Bind address. Use loopback for local access and HTTPS."},
        {"API_PORT", "4000", "Gallery and API port"},
        {"ADMIN_PORT", "4002", "Administration port on this phone"},
        {"JWT_SECRET", "", "Blank uses the saved generated secret. Changing it signs clients out."},
        {"CORS_ORIGINS", "", "Comma-separated browser origins"},
        {"STORAGE_ROOT_ALLOWLIST", "", "Comma-separated paths for per-user storage"},
        {"FFMPEG_PATH", "", "Blank uses bundled FFmpeg. Custom paths must be executable on Android."},
        {"TEMPORARY_SHARE_ROOT", "/var/lib/oblaknest-shares", "Used by the isolated Linux reader"},
        {"TEMPORARY_SHARE_ORIGIN", "https://share.example.com", "Used by the isolated Linux reader"},
    };

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("host", Context.MODE_PRIVATE);
    }

    static Map<String, String> options(Context context) {
        var values = new LinkedHashMap<String, String>();
        for (String[] option : OPTIONS) values.put(option[0], prefs(context).getString(option[0], option[1]));
        return values;
    }

    static String title(Context context) {
        return prefs(context).getString("APP_NAME", DEFAULT_NAME) + " Server";
    }

    static String apiUrl(Context context) {
        var saved = prefs(context);
        String host = saved.getString("API_HOST", "").equals("::1") ? "[::1]" : "127.0.0.1";
        return "http://" + host + ":" + saved.getString("API_PORT", "4000");
    }

    static String adminUrl(Context context) {
        return "http://127.0.0.1:" + prefs(context).getString("ADMIN_PORT", "4002");
    }

    static File privateData(Context context) {
        return new File(context.getFilesDir(), "library");
    }

    static File data(Context context) throws IOException {
        String path = prefs(context).getString("DATA_ROOT", "");
        if (!path.isEmpty()) return checkedDirectory(context, new File(path));
        File directory = privateData(context);
        if (!directory.mkdirs() && !directory.isDirectory()) throw new IOException("Could not create the private library folder.");
        return directory;
    }

    static File checkedDirectory(Context context, File directory) throws IOException {
        File path = directory.getCanonicalFile();
        for (File appRoot : context.getExternalFilesDirs(null)) {
            if (appRoot != null && isBelow(path, appRoot.getCanonicalFile())) return writable(path);
        }
        var storage = context.getSystemService(StorageManager.class);
        for (var volume : storage.getStorageVolumes()) {
            if (!Environment.MEDIA_MOUNTED.equals(volume.getState())) continue;
            File root = Build.VERSION.SDK_INT >= 30 ? volume.getDirectory() :
                    volume.isPrimary() ? Environment.getExternalStorageDirectory() : null;
            if (root == null) continue;
            root = root.getCanonicalFile();
            var android = new File(root, "Android");
            if (isBelow(path, root) && !path.equals(android) && !isBelow(path, android)) return writable(path);
        }
        throw new IOException("Choose a local folder on mounted storage.");
    }

    private static boolean isBelow(File path, File root) {
        return path.getPath().startsWith(root.getPath() + File.separator);
    }

    private static File writable(File directory) throws IOException {
        if (!directory.isDirectory() || !directory.canRead() || !directory.canWrite()) {
            throw new IOException("The selected library folder is unavailable or read-only.");
        }
        return directory;
    }

    static void validate(Map<String, String> options) throws IOException {
        String name = options.get("APP_NAME");
        if (name.isEmpty() || name.length() > 80) throw new IOException("Enter an app name up to 80 characters.");
        String mode = options.get("NODE_ENV");
        if (!mode.equals("production") && !mode.equals("development")) throw new IOException("Use production or development for NODE_ENV.");
        String host = options.get("API_HOST");
        if (host.isEmpty() || host.length() > 253 || !host.matches("[A-Za-z0-9._:%-]+")) throw new IOException("Enter a valid API_HOST.");
        int api = port(options, "API_PORT");
        int admin = port(options, "ADMIN_PORT");
        if (api == admin) throw new IOException("API_PORT and ADMIN_PORT must be different.");
        String secret = options.get("JWT_SECRET");
        if (!secret.isEmpty() && secret.getBytes(StandardCharsets.UTF_8).length < 32) throw new IOException("Use at least 32 bytes for JWT_SECRET.");
        for (String key : new String[]{"APP_ICON", "FFMPEG_PATH", "TEMPORARY_SHARE_ROOT"}) {
            String path = options.get(key);
            if (!path.isEmpty() && !new File(path).isAbsolute()) throw new IOException(key + " needs an absolute path.");
        }
        try {
            var origin = new java.net.URI(options.get("TEMPORARY_SHARE_ORIGIN"));
            if (!"https".equals(origin.getScheme()) || origin.getHost() == null) throw new java.net.URISyntaxException("", "");
        } catch (java.net.URISyntaxException error) {
            throw new IOException("Enter an HTTPS origin for TEMPORARY_SHARE_ORIGIN.");
        }
    }

    private static int port(Map<String, String> options, String key) throws IOException {
        try {
            int value = Integer.parseInt(options.get(key));
            if (value >= 1024 && value <= 65535) return value;
        } catch (NumberFormatException ignored) {
            // The same validation applies to empty and non-numeric entries.
        }
        throw new IOException(key + " must be between 1024 and 65535.");
    }

    static Map<String, String> environment(Context context, boolean models) throws IOException {
        var saved = prefs(context);
        var config = options(context);
        validate(config);
        config.put("DATA_ROOT", data(context).getPath());
        if (models) return config;

        String password = saved.getString("password", "");
        if (password.length() < 12) throw new IOException("Set an administration password of at least 12 characters.");
        String secret = config.get("JWT_SECRET");
        if (secret.isEmpty()) {
            secret = saved.getString("secret", "");
            if (secret.isEmpty()) {
                byte[] random = new byte[32];
                new SecureRandom().nextBytes(random);
                secret = Base64.getUrlEncoder().withoutPadding().encodeToString(random);
                if (!saved.edit().putString("secret", secret).commit()) throw new IOException("Could not save server settings.");
            }
        }
        config.put("FILE_ENCRYPTION_KEY_FILE", new File(context.getNoBackupFilesDir(), "file-recovery-key").getPath());
        config.put("JWT_SECRET", secret);
        config.put("ADMIN_USERNAME", saved.getString("username", "admin"));
        config.put("ADMIN_PASSWORD", password);
        config.put("HOST_ADMIN_API", apiUrl(context));
        if (HostService.certificate(context).isFile()) config.put("HOST_TLS_PEM", HostService.certificate(context).getPath());
        return config;
    }
}
