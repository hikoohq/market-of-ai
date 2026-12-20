import { createConnection, type Socket } from "node:net";

const socketPath = process.argv[2];
let socket: Socket | undefined;
let finished = false;
const deadline = setTimeout(() => finish(), 1_100);

function finish(decision: { decision?: "allow" | "deny"; reason?: string } = {}) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  process.stdin.pause();
  socket?.destroy();
  process.stdout.write(JSON.stringify(decision) + "\n", () => process.exit(0));
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.once("error", () => finish());
process.stdin.once("end", () => {
  try {
    const { conversationId, hookEventName, toolCall } = JSON.parse(input);
    if (!socketPath || hookEventName !== "PreToolUse" || typeof conversationId !== "string" || !conversationId.trim() ||
        typeof toolCall?.name !== "string" || !toolCall.name.trim()) {
      finish();
      return;
    }
    const { name } = toolCall;
    let args: { ServerName: string; ToolName: string } | undefined;
    if (name === "call_mcp_tool") {
      const { ServerName, ToolName } = toolCall.args ?? {};
      if (typeof ServerName !== "string" || !ServerName.trim() || typeof ToolName !== "string" || !ToolName.trim()) {
        finish();
        return;
      }
      args = { ServerName, ToolName };
    }
    let response = "";
    socket = createConnection(socketPath, () => socket?.write(JSON.stringify({ hookEventName, conversationId, toolCall: { name, args } }) + "\n"));
    socket.setEncoding("utf8");
    socket.once("error", () => finish());
    socket.on("data", chunk => { response += chunk; });
    socket.once("end", () => {
      try {
        const { decision, reason } = JSON.parse(response);
        if (decision === "allow" || decision === "deny") {
          finish({ decision, ...(typeof reason === "string" && { reason }) });
          return;
        }
      } catch { /* Leave the host's native policy in effect. */ }
      finish();
    });
  } catch {
    finish();
  }
});
