import { createTemporaryShareServer } from "./temporarySharePublic.js";
import { checkedDirectory } from "./temporaryShareFiles.js";

const root = process.env.SHARE_ROOT || "/shares";
await checkedDirectory(root);
const server = await createTemporaryShareServer({
  root,
  origin: process.env.SHARE_ORIGIN || "https://share.example.com",
  webRoot: process.env.SHARE_WEB_ROOT || "/app/public",
  proxySocket: true,
});
const socket = process.env.SHARE_SOCKET || "/run/oblaknest-share/http.sock";
process.umask(0o007);
if (process.env.LISTEN_FDS === "1" && Number(process.env.LISTEN_PID) === process.pid) {
  server.listen({ fd: 3 }, () => console.log("Temporary share reader using its private proxy socket."));
} else {
  server.listen(socket, () => console.log("Temporary share reader listening on its private socket."));
}
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
