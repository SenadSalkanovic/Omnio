package org.oblaknest.server;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

public final class HostService extends Service {
    static final String STOP = "org.oblaknest.server.STOP";
    static final String MODELS = "org.oblaknest.server.MODELS";
    private static final String CHANNEL = "hosting";
    private static final int NOTICE = 1;

    enum Phase { STOPPED, STARTING, RUNNING, DOWNLOADING, STOPPING, FAILED }
    static volatile Phase phase = Phase.STOPPED;
    static volatile String detail = "";
    private final List<Child> children = new ArrayList<>();
    private volatile boolean closing;
    private Thread worker;

    static File certificate(Context context) {
        return new File(context.getFilesDir(), "https.pem");
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            if (worker == null) stopSelf();
            else {
                phase = Phase.STOPPING;
                cancel();
            }
            return START_NOT_STICKY;
        }
        if (worker != null) return START_NOT_STICKY;

        boolean models = intent != null && MODELS.equals(intent.getAction());
        detail = "";
        phase = models ? Phase.DOWNLOADING : Phase.STARTING;
        getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHANNEL, "Server activity", NotificationManager.IMPORTANCE_LOW));
        Notification notice = notice(models ? "Downloading search models…" : "Starting server…");
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTICE, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(NOTICE, notice);
        worker = new Thread(() -> run(models), "omnio-host");
        worker.start();
        return START_NOT_STICKY;
    }

    private Notification notice(String message) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, HostActivity.class),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, HostService.class).setAction(STOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, CHANNEL)
                .setContentTitle(HostSettings.title(this))
                .setContentText(message)
                .setSmallIcon(R.drawable.ic_server)
                .setContentIntent(open)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .build();
    }

    @android.annotation.SuppressLint("WakelockTimeout")
    private void run(boolean models) {
        PowerManager.WakeLock wake = getSystemService(PowerManager.class)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Omnio:hosting");
        // The user controls the hosting session with Start and Stop.
        wake.acquire();
        String failure = null;
        try {
            NodeRuntime runtime = new NodeRuntime(this);
            Map<String, String> config = HostSettings.environment(this, models);
            if (models) {
                Child child = start(runtime, config, "scripts/fetch-models.mjs");
                if (child.process.waitFor() != 0) throw child.failure();
                detail = "Search models are ready. Start the server to begin indexing.";
            } else {
                Child api = start(runtime, config, "start.mjs", "api");
                api.awaitReady();
                Child admin = start(runtime, config, "start.mjs", "admin");
                admin.awaitReady();
                phase = Phase.RUNNING;
                getSystemService(NotificationManager.class).notify(NOTICE, notice("Server running"));
                while (api.process.isAlive() && admin.process.isAlive()) Thread.sleep(250);
                throw (api.process.isAlive() ? admin : api).failure();
            }
        } catch (Exception error) {
            if (!closing) {
                failure = error.getMessage() == null ? "Server stopped unexpectedly." : error.getMessage();
                Log.e("OmnioHost", "Host task failed", error);
            }
        } finally {
            wake.release();
            Thread.interrupted();
            shutdownChildren();
            if (failure != null) detail = failure;
            phase = failure == null ? Phase.STOPPED : Phase.FAILED;
            stopSelf();
        }
    }

    private synchronized Child start(NodeRuntime runtime, Map<String, String> config, String... args)
            throws IOException, InterruptedException {
        if (closing) throw new InterruptedException();
        Child child = new Child(runtime.launch(config, args));
        children.add(child);
        return child;
    }

    private synchronized void cancel() {
        closing = true;
        for (Child child : children) child.stop();
        if (worker != null) worker.interrupt();
    }

    private void shutdownChildren() {
        List<Child> active;
        synchronized (this) {
            active = new ArrayList<>(children);
            children.clear();
        }
        for (Child child : active) child.stop();
        for (Child child : active) {
            try {
                if (!child.process.waitFor(2, TimeUnit.SECONDS)) child.process.destroyForcibly();
            } catch (InterruptedException error) {
                child.process.destroyForcibly();
                Thread.currentThread().interrupt();
            }
        }
    }

    @Override public void onDestroy() {
        cancel();
        super.onDestroy();
    }

    private static final class Child {
        final Process process;
        final ArrayDeque<String> logs = new ArrayDeque<>();
        volatile boolean ready;
        final Thread output;

        Child(Process process) {
            this.process = process;
            output = new Thread(this::read, "omnio-node-output");
            output.start();
        }

        void read() {
            try (var reader = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                for (String line; (line = reader.readLine()) != null; ) {
                    if (line.equals("OMNIO_READY")) {
                        ready = true;
                    } else {
                        Log.i("OmnioHost", line);
                        synchronized (logs) {
                            if (logs.size() == 12) logs.removeFirst();
                            logs.addLast(line);
                        }
                    }
                }
            } catch (IOException ignored) {
                // Node may close its output during a stop.
            }
        }

        void awaitReady() throws IOException, InterruptedException {
            long deadline = SystemClock.elapsedRealtime() + 30000;
            while (!ready) {
                if (!process.isAlive()) throw failure();
                if (SystemClock.elapsedRealtime() >= deadline) {
                    throw new IOException("Server did not start within 30 seconds.\n" + logTail());
                }
                Thread.sleep(100);
            }
        }

        IOException failure() throws InterruptedException {
            output.join(500);
            return new IOException("Server process stopped (exit " + process.exitValue() + ").\n" + logTail());
        }

        String logTail() {
            synchronized (logs) {
                return String.join("\n", logs);
            }
        }

        void stop() {
            try {
                process.getOutputStream().close();
            } catch (IOException ignored) {
                process.destroy();
            }
        }
    }
}
