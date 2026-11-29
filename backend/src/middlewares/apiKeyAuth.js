import { timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export async function apiKeyAuth(request, reply) {
  const rawKey = request.headers["x-api-key"];
  const key = Array.isArray(rawKey) ? rawKey[0] : (rawKey || "");
  if (!config.adminApiKey) {
    return reply.code(500).send({
      code: 500,
      message: "服务器未配置 ADMIN_API_KEY 环境变量，请在 .env 中设置",
    });
  }
  if (!safeCompare(key, config.adminApiKey)) {
    return reply.code(401).send({ code: 401, message: "API Key 错误，验证失败" });
  }
}
