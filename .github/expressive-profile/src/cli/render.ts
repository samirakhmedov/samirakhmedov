import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import core from "../render/core-icons.json";
import { readme, render, streakOf, type Config, type Data, type Day, type Icons, type Repo } from "../render";

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const privateToken = process.env.PROFILE_TOKEN || "";

async function graphql<T>(query: string, variables: object = {}): Promise<T> {
  const r = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${token}`, "User-Agent": "expressive-profile" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

const REPO = `name url description isFork stargazerCount repositoryTopics(first:10){nodes{topic{name}}}`;

interface RawRepo {
  name: string;
  url: string;
  description: string | null;
  isFork: boolean;
  stargazerCount: number;
  repositoryTopics: { nodes: { topic: { name: string } }[] };
}

function repo(n: RawRepo): Repo {
  return {
    name: n.name,
    url: n.url,
    text: (n.description || "").trim(),
    fork: n.isFork,
    stars: n.stargazerCount,
    topics: n.repositoryTopics.nodes.map((t) => t.topic.name),
  };
}

async function privateRepoCount(login: string, previous?: number): Promise<number> {
  if (!privateToken) throw new Error("PROFILE_TOKEN is not set");
  let count = 0;
  for (let page = 1; ; page++) {
    const r = await fetch(`https://api.github.com/user/repos?visibility=private&affiliation=owner&per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${privateToken}`, "User-Agent": "expressive-profile" },
    });
    if (!r.ok) throw new Error(`private repository request failed: HTTP ${r.status}`);
    const list = (await r.json()) as { private: boolean; owner: { login: string } }[];
    if (list.some((x) => !x.private || x.owner.login.toLowerCase() !== login.toLowerCase()))
      throw new Error("PROFILE_TOKEN does not list only the profile owner's private repositories");
    count += list.length;
    if (list.length < 100) break;
  }
  if (count === 0) throw new Error("PROFILE_TOKEN lists no private repositories");
  if (previous !== undefined && count < previous && process.env.ALLOW_LOWER_PRIVATE_COUNT !== "true")
    throw new Error("private repository count dropped: check the token's repository access, or run with allow_lower_private_count");
  return count;
}

async function fetchData(login: string): Promise<Omit<Data, "privateRepos">> {
  const { user } = await graphql<{ user: any }>(
    `query($login:String!){user(login:$login){
      followers{totalCount}
      repositories(ownerAffiliations:OWNER,privacy:PUBLIC,first:100,orderBy:{field:STARGAZERS,direction:DESC}){totalCount nodes{${REPO}}}
      pinnedItems(first:6,types:REPOSITORY){nodes{... on Repository{${REPO}}}}
      contributionsCollection{contributionCalendar{totalContributions weeks{contributionDays{contributionCount date weekday}}}}}}`,
    { login },
  );
  const nodes: RawRepo[] = user.repositories.nodes;
  const today = new Date().toISOString().slice(0, 10);
  const days: (Day | null)[][] = [];
  for (const w of user.contributionsCollection.contributionCalendar.weeks.slice(-3)) {
    const row: (Day | null)[] = Array(7).fill(null);
    for (const d of w.contributionDays) row[d.weekday] = { c: d.contributionCount, day: +d.date.slice(8), today: d.date === today };
    days.push(row);
  }
  while (days.length < 3) days.unshift(Array(7).fill(null));
  const counts: number[] = user.contributionsCollection.contributionCalendar.weeks
    .flatMap((w: any) => w.contributionDays)
    .filter((d: any) => d.date <= today)
    .map((d: any) => d.contributionCount);
  return {
    stars: nodes.filter((r) => !r.isFork).reduce((a, r) => a + r.stargazerCount, 0),
    contributions: user.contributionsCollection.contributionCalendar.totalContributions,
    repos: user.repositories.totalCount,
    followers: user.followers.totalCount,
    days,
    streak: streakOf(counts),
    pins: user.pinnedItems.nodes.filter(Boolean).map(repo),
    all: nodes.map(repo),
  };
}

async function avatar(login: string) {
  try {
    const r = await fetch(`https://github.com/${login}.png?size=320`);
    if (!r.ok) return null;
    const type = r.headers.get("content-type") || "image/png";
    return `data:${type};base64,${Buffer.from(await r.arrayBuffer()).toString("base64")}`;
  } catch {
    return null;
  }
}

function hash(s: string) {
  let h = 0;
  for (let n = 0; n < s.length; n++) h = (h * 31 + s.charCodeAt(n)) | 0;
  return (h >>> 0).toString(16);
}

// Main
async function main() {
  const config: Config = JSON.parse(readFileSync("profile.json", "utf8"));
  const icons: Icons = structuredClone(core) as Icons;
  if (existsSync(".profile/icons.json")) {
    const own: Icons = JSON.parse(readFileSync(".profile/icons.json", "utf8"));
    Object.assign(icons.symbol, own.symbol);
    Object.assign(icons.brand, own.brand);
  }
  mkdirSync(".profile", { recursive: true });
  const cacheFile = ".profile/data.json";
  const cached = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : null;
  const privateRepos = await privateRepoCount(config.login, cached?.privateRepos);
  const data: Data = { ...(await fetchData(config.login)), privateRepos };
  const ava = await avatar(config.login);
  const { days, ...rest } = data;
  const day = new Date().toISOString().slice(0, 10);
  const key = hash(JSON.stringify({ rest, day, avatar: ava ? hash(ava) : null, config }));
  if (process.env.GITHUB_EVENT_NAME === "schedule" && cached?.key === key) {
    console.log("no changes");
    return;
  }
  writeFileSync(cacheFile, JSON.stringify({ key, ...data }, null, 1));
  const files = render(config, data, icons, ava);
  mkdirSync("assets", { recursive: true });
  for (const f of readdirSync("assets")) if (f.endsWith(".svg") && !files[`assets/${f}`]) unlinkSync(`assets/${f}`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  writeFileSync("README.md", readme(config, data, files));
  console.log("done");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
