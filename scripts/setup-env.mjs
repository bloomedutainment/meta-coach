import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".env");
const examplePath = join(root, ".env.example");

if (existsSync(envPath)) {
  console.log(".env already exists — edit it with your API key and Neo4j URI.");
  process.exit(0);
}

copyFileSync(examplePath, envPath);
console.log("Created .env from .env.example");
console.log("Next: set GEMINI_API_KEY, NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD, then run yarn dev.");
