import type { Skill, SkillReadResult, SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import type { Db } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { loadPlaybook, playbookSkill } from "./company-playbook";
import monthlySalesReviewSkill from "./v1/monthly-sales-review/SKILL.md?raw";
import monthlySalesReviewTemplate from "./v1/monthly-sales-review/references/report-template.md?raw";
import monthlySalesReviewWidgets from "./v1/monthly-sales-review/references/widgets.md?raw";

// The skills this server offers (Skills over MCP, step 10), as one SkillSource
// for the SDK's SkillsExtension (src/server.ts).
//
// Why a source of our own and not SkillCatalog.load(): createServer runs on
// every request and is synchronous, and a server can attach only ONE skills
// extension. Step 10's company-playbook skill is built per company, so the
// shared skills and the per-company ones must come from the same source, and
// only a source sees the caller.
//
// The files are bundled into the Worker as text (?raw), because a Worker has
// no file system. The folder carries the version (v1): a new version of a
// skill goes in a new folder and gets a new URI, so a client that approved v1
// never loads v2 without being asked.

const BASE_URI = "skill://stockroom/";

// One skill's files, keyed by their path inside the skill's folder.
const SHARED_SKILLS: Record<string, Record<string, string>> = {
  "v1/monthly-sales-review": {
    "SKILL.md": monthlySalesReviewSkill,
    "references/report-template.md": monthlySalesReviewTemplate,
    "references/widgets.md": monthlySalesReviewWidgets,
  },
};

interface Built {
  entry: Skill;
  // The file contents by full URI: only these are ever served.
  files: Map<string, string>;
}

// skillEntry() computes each file's sha256 digest and size, reads the
// frontmatter and checks the naming rules (the last folder must equal `name`).
// The shared files are the same for every request, so this runs once per
// isolate and the promise is reused.
let sharedSkills: Promise<Built[]> | undefined;
function shared(): Promise<Built[]> {
  sharedSkills ??= Promise.all(
    Object.entries(SHARED_SKILLS).map(async ([path, files]) => ({
      entry: await skillEntry(path, files, { baseUri: BASE_URI }),
      files: new Map(Object.entries(files).map(([file, text]) => [`${BASE_URI}${path}/${file}`, text])),
    })),
  );
  // A failed build must not stick for the life of the isolate.
  sharedSkills.catch(() => {
    sharedSkills = undefined;
  });
  return sharedSkills;
}

const mimeTypeOf = (uri: string) => (uri.endsWith(".md") ? "text/markdown" : "text/plain");

// The skills THIS caller may see: the shared skills, the same for every
// member of every company, plus the caller's own company's playbook when its
// admins have set one (src/skills/company-playbook.ts). The company comes
// from `ctx`, the verified token and membership, never from the request.
// Anything not returned by `visible()` is unknown: get and read return
// undefined, which the SDK turns into -32602, so a guessed URI reveals nothing.
export function createSkillSource(ctx: TenantContext, db: Db, cache: KVNamespace): SkillSource {
  // The caller's playbook, loaded at most once per request: list, get and
  // read in the same request share it.
  let own: Promise<Built[]> | undefined;
  const companySkills = (): Promise<Built[]> =>
    (own ??= loadPlaybook(db, cache, ctx).then(async (playbook) => {
      if (!playbook) return [];
      const { entry, text } = await playbookSkill(playbook, BASE_URI);
      return [{ entry, files: new Map([[entry.uri, text]]) }];
    }));
  const visible = async () => [...(await shared()), ...(await companySkills())];

  return {
    async list() {
      return { skills: (await visible()).map((skill) => skill.entry) };
    },
    async get(uri) {
      return (await visible()).find((skill) => skill.entry.uri === uri)?.entry;
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      for (const skill of await visible()) {
        const text = skill.files.get(uri);
        if (text !== undefined) return { text, mimeType: mimeTypeOf(uri) };
      }
      return undefined;
    },
  };
}
