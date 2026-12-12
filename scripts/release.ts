import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { inc, rcompare, valid } from "semver";

const UNRELEASED = "## [Unreleased]";
const STEPS = ["patch", "minor", "major"] as const;
const HEADER = /^## \[([^\]]+)\] - (\d{4}-\d{2}-\d{2})$/;

function git(...args: string[]) {
	return execFileSync("git", args, { encoding: "utf8" }).replaceAll("\r\n", "\n");
}

function latestRelease() {
	const tags = git("tag", "--merged", "HEAD", "--list", "v*").trim().split("\n");
	const versions = tags.map(tag => tag.slice(1)).filter(version => version && valid(version) === version);
	const latest = versions.sort(rcompare)[0];
	if (!latest) throw new Error("No release tag on this branch. Fetch the release history and tags first.");
	return latest;
}

function checkStep(previous: string, version: string, changes: string) {
	const step = STEPS.find(step => inc(previous, step) === version);
	if (!step) throw new Error(`Expected one SemVer increment after ${previous}, got ${version}`);
	if (!/^- \S/m.test(changes)) throw new Error("No release notes under Unreleased");
	if (step === "patch" && /^### Added$/m.test(changes))
		throw new Error("New features require a minor or major release");
}

function pluginVersion(source: string) {
	const plugin = Bun.TOML.parse(source);
	if (!("version" in plugin)) throw new Error("Missing Tern version");
	return plugin.version;
}

function release(args: string[]) {
	const [command, step] = args;
	const bump = STEPS.find(candidate => candidate === step);
	if (args.length && (command !== "prepare" || !bump || args.length !== 2)) {
		throw new Error("Usage: bun run release:check or bun run release:prepare patch|minor|major");
	}

	const previous = latestRelease();
	const pkg = readFileSync("package.json", "utf8");
	const plugin = readFileSync("tern/plugin.toml", "utf8");
	const log = readFileSync("CHANGELOG.md", "utf8").replaceAll("\r\n", "\n");
	const version: unknown = JSON.parse(pkg).version;
	if (typeof version !== "string" || valid(version) !== version) throw new Error("Invalid OMP release version");
	if (pluginVersion(plugin) !== version) throw new Error("Tern and OMP versions differ");

	// The tagged log includes the original untagged 0.1.0 entry. Preserve it and every later release verbatim.
	const published = git("show", `v${previous}:CHANGELOG.md`);
	const start = published.indexOf(`## [${previous}] - `);
	const history = published.slice(start);
	if (start < 0 || !log.endsWith(history)) throw new Error(`Release history differs from v${previous}`);
	const pending = log
		.slice(0, -history.length)
		.split(/(?=^## )/m)
		.slice(1);
	if (!pending[0]?.startsWith(`${UNRELEASED}\n`)) throw new Error("Expected Unreleased first");
	if (version !== previous) {
		const [heading, ...notes] = (pending[1] ?? "").split("\n");
		const released = HEADER.exec(heading)?.[1];
		if (pending.length !== 2 || released !== version || pending[0].trim() !== UNRELEASED) {
			throw new Error(`Expected one prepared release for ${version} and an empty Unreleased section`);
		}

		checkStep(previous, version, notes.join("\n"));
		if (bump) throw new Error(`Release ${version} is already prepared`);
		return;
	}

	if (pending.length !== 1) throw new Error("Keep unpublished changes under Unreleased");
	if (!bump) return;
	const next = inc(version, bump);
	if (!next) throw new Error(`Cannot increment ${version}`);
	checkStep(version, next, pending[0]);
	const date = new Date().toISOString().slice(0, 10);
	const nextPkg = pkg.replace(/("version"\s*:\s*")[^"]+"/, `$1${next}"`);
	const nextPlugin = plugin.replace(/^(version\s*=\s*")[^"]+"/m, `$1${next}"`);
	if (JSON.parse(nextPkg).version !== next || pluginVersion(nextPlugin) !== next) {
		throw new Error("Could not locate both version fields");
	}

	writeFileSync("package.json", nextPkg);
	writeFileSync("tern/plugin.toml", nextPlugin);
	writeFileSync("CHANGELOG.md", log.replace(/^## \[Unreleased\]$/m, `${UNRELEASED}\n\n## [${next}] - ${date}`));
}

release(process.argv.slice(2));
