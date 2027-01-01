import fs from "node:fs";
import path from "node:path";
import { c, errorMessage, randomToken, runtimeDir } from "./util";

/**
 * Update ani-conn.
 *
 * - Installer-managed copy (no .git): download the latest install.sh and run
 *   it against the current install/bin directories.
 * - Git checkout: fast-forward pull and reinstall dependencies.
 */
export async function runUpdate(): Promise<number> {
  const appRoot = path.resolve(import.meta.dir, "..");
  const repo = process.env.ANI_CONN_REPO || "shounakpaul/ani-conn-cli";
  const branch = process.env.ANI_CONN_BRANCH || "main";
  const installUrlOverride = process.env.ANI_CONN_INSTALL_URL;
  const isGitCheckout = fs.existsSync(path.join(appRoot, ".git"));

  if (isGitCheckout && !installUrlOverride) {
    console.log(`${c.dim}Updating ani-conn from git checkout: ${appRoot}${c.reset}`);
    const git = Bun.which("git");
    if (!git) {
      console.error(`${c.red}git not found.${c.reset} Install git or reinstall ani-conn with install.sh.`);
      return 1;
    }

    const pull = Bun.spawnSync([git, "-C", appRoot, "pull", "--ff-only"], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    if (pull.exitCode !== 0) {
      console.error(
        `${c.red}Could not update the git checkout.${c.reset} Check that the current branch has an upstream and try again.`,
      );
      return pull.exitCode ?? 1;
    }

    const install = Bun.spawn([process.execPath, "install"], {
      cwd: appRoot,
      stdio: ["inherit", "inherit", "inherit"],
    });
    const installCode = await install.exited;
    if (installCode !== 0) {
      console.error(`${c.red}Dependency install failed.${c.reset}`);
      return installCode ?? 1;
    }

    console.log(`${c.green}ani-conn updated.${c.reset} Restart ani-conn to use the new version.`);
    return 0;
  }

  const installDir = process.env.ANI_CONN_INSTALL_DIR || appRoot;
  const binDir =
    process.env.ANI_CONN_BIN_DIR || path.join(process.env.HOME || "", ".local", "bin");
  const installUrl =
    installUrlOverride || `https://raw.githubusercontent.com/${repo}/${branch}/install.sh`;

  let scriptPath: string;
  let tempScript: string | null = null;

  if (/^https?:\/\//.test(installUrl) || installUrl.startsWith("file://")) {
    tempScript = path.join(runtimeDir(), `update-${randomToken(5)}.sh`);
    console.log(`${c.dim}Downloading updater from ${installUrl}...${c.reset}`);
    const curl = Bun.spawn(["curl", "-fsSL", installUrl, "-o", tempScript], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    const curlCode = await curl.exited;
    if (curlCode !== 0) {
      try {
        fs.unlinkSync(tempScript);
      } catch {}
      console.error(
        `${c.red}Update failed:${c.reset} could not download the installer from ${installUrl}`,
      );
      return 1;
    }
    scriptPath = tempScript;
  } else if (installUrl.startsWith("/") || installUrl.startsWith(".")) {
    scriptPath = path.resolve(installUrl);
    if (!fs.existsSync(scriptPath)) {
      console.error(`${c.red}Update failed:${c.reset} installer not found at ${scriptPath}`);
      return 1;
    }
  } else {
    console.error(`${c.red}Invalid updater URL:${c.reset} ${installUrl}`);
    return 1;
  }

  try {
    console.log(`${c.bold}Updating ani-conn...${c.reset}`);
    const child = Bun.spawn(["sh", scriptPath], {
      stdio: ["inherit", "inherit", "inherit"],
      env: {
        ...process.env,
        ANI_CONN_REPO: repo,
        ANI_CONN_BRANCH: branch,
        ANI_CONN_DIR: installDir,
        ANI_CONN_BIN_DIR: binDir,
      },
    });
    const code = await child.exited;
    if (code !== 0) {
      console.error(`${c.red}Update failed.${c.reset}`);
      return code ?? 1;
    }
    console.log(`${c.green}ani-conn updated.${c.reset} Restart ani-conn to use the new version.`);
    return 0;
  } catch (err) {
    console.error(`${c.red}Update failed:${c.reset} ${errorMessage(err)}`);
    return 1;
  } finally {
    if (tempScript) {
      try {
        fs.unlinkSync(tempScript);
      } catch {}
    }
  }
}
