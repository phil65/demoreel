/** Writes schema/stage.schema.json from the zod schema in src/stage-spec.ts. */
import fs from "node:fs";
import path from "node:path";
import { stageJsonSchema } from "../src/stage-spec.ts";

const file = path.resolve(import.meta.dirname, "../schema/stage.schema.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, `${JSON.stringify(stageJsonSchema(), null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), file)}`);
