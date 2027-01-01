#!/usr/bin/env bun
import { createInterface, type Interface } from "node:readline/promises";
import { runHost } from "./host";
import { runJoin } from "./join";
import { runUpdate } from "./update";
import { c } from "./util";

async function ask(rl: Interface, question: string): Promise<string | null> {
  try {
    return (await rl.question(question)).trim();
  } catch {
    return null;
  }
}

function printHelp(): void {
  console.log(`ani-conn — watch anime together with ani-cli + mpv, synced

Usage:
  ani-conn                            Interactive menu (create or join a session)
  ani-conn create [ani-cli args...]   Create a session and start ani-cli
  ani-conn join [code]                Join a session with a 5-digit code
  ani-conn -U, --update               Update ani-conn to the latest version

Environment:
  ANI_CONN_MPV                    mpv binary to use (default: mpv)
  ANI_CONN_OPENTUNNEL_PROFILE     OpenTunnel profile (default: ani-conn)
  ANI_CONN_NTFY_URL               Rendezvous service URL (default: https://ntfy.sh)
  ANI_CONN_DEBUG=1                Write debug logs to ~/.local/state/ani-conn/debug.log`);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const first = args[0];

  if (first === "-h" || first === "--help" || first === "help") {
    printHelp();
    return 0;
  }
  if (first === "-v" || first === "--version") {
    console.log("ani-conn 0.2.0");
    return 0;
  }
  if (first === "-U" || first === "--update" || first === "update") {
    return runUpdate();
  }
  if (first === "create" || first === "host") {
    return runHost(args.slice(1));
  }
  if (first === "join") {
    return runJoin(args[1]);
  }
  if (first !== undefined) {
    console.error(`${c.red}Unknown command:${c.reset} ${first}\n`);
    printHelp();
    return 1;
  }

  console.log(`\n${c.bold}${c.cyan}ani-conn${c.reset} ${c.dim}— watch anime together, synced${c.reset}\n`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let choice: "create" | "join" | null = null;
    while (!choice) {
      const answer = await ask(
        rl,
        `What do you want to do?\n` +
          `  ${c.bold}1)${c.reset} Create session\n` +
          `  ${c.bold}2)${c.reset} Join session\n` +
          `Choose [1/2]: `,
      );
      if (answer === null) return 1;
      const normalized = answer.toLowerCase();
      if (answer === "1" || normalized === "create") choice = "create";
      else if (answer === "2" || normalized === "join") choice = "join";
      else if (answer !== "") {
        console.log(`${c.yellow}Please enter 1 or 2.${c.reset}`);
      }
    }

    if (choice === "create") {
      rl.close();
      return runHost();
    }

    const code = await ask(rl, "Enter 5-digit session code: ");
    rl.close();
    if (!code) return 1;
    return runJoin(code);
  } catch {
    rl.close();
    return 1;
  }
}

const exitCode = await main();
process.exit(exitCode);
