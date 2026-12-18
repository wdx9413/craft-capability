import { execFile } from "node:child_process";
import { promisify } from "node:util";

export async function runTrial({prompt,cwd,model,env=process.env,timeout=120000,blind=false}) {
  const args = ["--print","--output-format","stream-json"];
  if (model) args.push("--model",model);
  const instructions = blind ? "" : "\nEnd with SKILLS_USED: followed by comma-separated skills actually used.";
  try {
    const {stdout} = await promisify(execFile)(env.SC_EVAL_AGY_BIN || "agy",[...args,"--",prompt+instructions],
      {cwd,env,timeout,maxBuffer:10*1024*1024});
    const trace = stdout.trim().split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line));
    const output = trace.map(e=>e.result ?? e.text ?? e.message?.content ?? "").join("\n");
    const reported = output.match(/^SKILLS_USED:\s*(.+)$/im)?.[1] ?? "";
    return {output,trace,skillsUsed:reported.split(",").map(s=>s.trim()).filter(Boolean),error:output ? null : "no response"};
  } catch (error) {
    return {output:"",trace:[],skillsUsed:[],error:"Antigravity trial failed: "+(error.code ?? error.name)};
  }
}
