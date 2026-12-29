// The machine this dock runs on and the name the dock goes by: in the title, the top
// bar, and under the icon when the page is installed as an app. Several machines each
// have a dock, so the name is the machine's unless the user sets one in Connect.
const fsp = require("fs").promises;
const os = require("os");
const path = require("path");

const MAX_NAME = 30;

function createHost({ settingsFile, port, hostsFile = path.join(os.homedir(), ".config", "td", "hosts") }) {
  async function readSettings() {
    try {
      return JSON.parse(await fsp.readFile(settingsFile, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return {};
      }
      throw error;
    }
  }

  // What td calls this machine: the `local` line of its hosts file, else the host name.
  async function machineName() {
    const hosts = await fsp.readFile(hostsFile, "utf8").catch(() => "");
    return (hosts.match(/^\s*local[ \t]+(\S.*?)\s*$/m) || [])[1] || os.hostname().split(".")[0];
  }

  async function describe() {
    const [settings, machine] = await Promise.all([readSettings(), machineName()]);
    return {
      name: settings.name || machine,
      machineName: machine,
      user: os.userInfo().username,
      registerCommand: `curl -fsS http://127.0.0.1:${port()}/api/register | sh`
    };
  }

  // An empty name goes back to the machine's.
  async function rename(value) {
    const name = String(value ?? "").trim().replace(/\s+/g, " ");
    if (name.length > MAX_NAME) {
      throw new Error(`The name must be at most ${MAX_NAME} characters.`);
    }
    const settings = { ...(await readSettings()), name };
    const temporary = `${settingsFile}.${process.pid}.tmp`;
    await fsp.writeFile(temporary, JSON.stringify(settings, null, 2));
    await fsp.rename(temporary, settingsFile);
    return describe();
  }

  return { describe, rename };
}

module.exports = { createHost };
