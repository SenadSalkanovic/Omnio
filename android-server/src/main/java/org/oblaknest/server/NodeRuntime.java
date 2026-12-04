package org.oblaknest.server;

import android.content.Context;
import android.system.Os;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

final class NodeRuntime {
    private final File nativeDir;
    private final File runtime;
    private final File temp;

    NodeRuntime(Context context) throws Exception {
        nativeDir = new File(context.getApplicationInfo().nativeLibraryDir);
        temp = context.getCacheDir();
        Path storage = new File(context.getFilesDir(), "runtimes").toPath();
        Files.createDirectories(storage);
        long version = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).lastUpdateTime;
        Path current = storage.resolve(Long.toString(version));
        if (!Files.isDirectory(current)) {
            Path staging = Files.createTempDirectory(storage, "install-");
            try {
                unpack(context, staging);
                link(staging, "bin/ffmpeg", "ffmpeg");
                link(staging, "bin/ffprobe", "ffprobe");
                Os.symlink("dist", staging.resolve("web/public").toString());
                link(staging, "node_modules/better-sqlite3/build/Release/better_sqlite3.node", "sqlite");
                String arch = nativeDir.getName().startsWith("arm64") ? "arm64" : "x64";
                String sharp = "node_modules/sharp/src/build/Release/sharp-android-" + arch;
                link(staging, sharp + "-" + packageVersion(staging, "sharp") + ".node", "sharp");
                link(staging, "node_modules/onnxruntime-node/bin/napi-v6/android/" + arch + "/onnxruntime_binding.node", "onnx");
                Files.move(staging, current);
            } finally {
                remove(staging);
            }
        }
        try (var versions = Files.list(storage)) {
            for (Path old : versions.collect(Collectors.toList())) if (!old.equals(current)) remove(old);
        }
        runtime = current.toFile();
    }

    private static String packageVersion(Path staging, String name) throws Exception {
        String json = new String(Files.readAllBytes(staging.resolve("node_modules/" + name + "/package.json")), StandardCharsets.UTF_8);
        return new org.json.JSONObject(json).getString("version");
    }

    private static void unpack(Context context, Path staging) throws IOException {
        try (var zip = new ZipInputStream(context.getAssets().open("runtime.zip"))) {
            for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                Path target = staging.resolve(entry.getName()).normalize();
                if (!target.startsWith(staging)) throw new IOException("Invalid runtime archive path");
                if (entry.isDirectory()) {
                    Files.createDirectories(target);
                } else {
                    Files.createDirectories(target.getParent());
                    Files.copy(zip, target);
                }
            }
        }
    }

    private void link(Path staging, String relative, String binary) throws Exception {
        Path target = staging.resolve(relative);
        File library = new File(nativeDir, "libomnio_" + binary + ".so");
        if (!library.isFile()) throw new IOException("Missing native runtime component " + binary);
        Files.createDirectories(target.getParent());
        Os.symlink(library.getPath(), target.toString());
    }

    private static void remove(Path directory) throws IOException {
        if (!Files.exists(directory)) return;
        try (var contents = Files.walk(directory)) {
            for (Path item : contents.sorted(Comparator.reverseOrder()).collect(Collectors.toList())) Files.delete(item);
        }
    }

    Process launch(Map<String, String> config, String... args) throws IOException {
        List<String> command = new ArrayList<>(Arrays.asList(
                new File(nativeDir, "libomnio_launch.so").getPath(),
                new File(nativeDir, "libomnio_node.so").getPath(),
                "--use-bundled-ca", "--preserve-symlinks"));
        command.addAll(Arrays.asList(args));
        ProcessBuilder builder = new ProcessBuilder(command).directory(runtime).redirectErrorStream(true);
        Map<String, String> env = builder.environment();
        env.putAll(config);
        env.put("HOME", config.get("DATA_ROOT"));
        env.put("TMPDIR", temp.getPath());
        env.put("LD_LIBRARY_PATH", nativeDir.getPath());
        env.put("FONTCONFIG_FILE", new File(runtime, "fonts.conf").getPath());
        if (config.get("FFMPEG_PATH").isEmpty()) env.put("FFMPEG_PATH", new File(runtime, "bin/ffmpeg").getPath());
        env.put("ORT_DISABLE_TELEMETRY", "1");
        return builder.start();
    }
}
