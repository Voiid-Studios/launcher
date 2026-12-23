import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
export function distributionFiles(version, platform) {
  if (!versionPattern.test(version)) throw new Error('Invalid release version.');
  const labels = {'windows-x64': 'Windows-x86_64', 'windows-arm64': 'Windows-ARM64', 'macos-x64': 'macOS-Intel', 'macos-arm64': 'macOS-Silicon'};
  if (!Object.hasOwn(labels, platform)) throw new Error('Unsupported build platform.');
  const stem = `VoiidStudiosLauncher-${version}+${labels[platform]}`;
  return platform.startsWith('windows-')
    ? [stem + '.exe', stem + '.exe.sig', platform === 'windows-x64' ? 'latest.json' : 'latest-windows-arm64.json']
    : [stem + '.dmg', stem + '.app.tar.gz', stem + '.app.tar.gz.sig',
      platform === 'macos-x64' ? 'latest-macos.json' : 'latest-macos-arm64.json'];
}


const repo = 'Voiid-Studios/launcher';
const metadataNames = ['latest.json','latest-macos.json','latest-macos-arm64.json'];
const targets = {
  'windows-x64': {prefix:'wx', label:'Windows (x86-64)', key:'windows-x86_64'},
  'windows-arm64': {prefix:'wa', label:'Windows (ARM64)', key:'windows-aarch64'},
  'macos-x64': {prefix:'mx', label:'MacOS (x86-64)', key:'darwin-x86_64'},
  'macos-arm64': {prefix:'ma', label:'MacOS (arm64)', key:'darwin-aarch64'},
};

function describe(platform, version) {
  const files = distributionFiles(version, platform);
  const {prefix, label, key} = targets[platform];
  const tag = prefix + version;
  const archive = encodeURIComponent(files.at(-3));
  const download = ref => `https://github.com/${repo}/releases/download/${ref}/${archive}`;
  return {platform, version, files, tag, key, title: label + ' ' + version,
    manifestName: files.at(-1), url: download(tag), legacy: download('v' + version)};
}

export function platformPlan(directory, platform, version) {
  const target = describe(platform, version);
  for (const name of target.files) {
    const stat = fs.lstatSync(path.join(directory, name));
    if (!stat.isFile() || !stat.size) throw new Error('Invalid installer asset');
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, target.manifestName), 'utf8'));
  const signature = fs.readFileSync(path.join(directory, target.files.at(-2)), 'utf8').trim();
  const entry = manifest.platforms?.[target.key];
  if (manifest.version !== version || !signature || entry?.signature !== signature ||
      ![target.url, target.legacy].includes(entry.url) || Object.keys(manifest.platforms).length !== 1) {
    throw new Error('Installer manifest does not match this platform, version and signature');
  }
  entry.url = target.url;
  return {...target, directory, manifest};
}

function gh(args, optional = false) {
  const result = spawnSync('gh', [...args, '--repo', repo], {encoding:'utf8', windowsHide:true, timeout:600000});
  if (result.status !== 0 || result.error) {
    if (optional && /release not found|HTTP 404/i.test(result.stderr ?? '')) return null;
    throw new Error('Release operation failed: ' + args[1]);
  }
  return result.stdout;
}

export function publishPlatform(plan, channel, run = gh) {
  if (!['stable','beta'].includes(channel) || /INDEV$/i.test(plan.version)) throw new Error('Invalid channel');
  const {tag, title, directory, version} = plan;
  const beta = channel === 'beta';
  const existing = run(['release','view',tag,'--json','isDraft,isPrerelease,name'], true);
  if (existing) {
    const release = JSON.parse(existing);
    if (release.name !== title || release.isPrerelease !== beta) throw new Error('Release identity mismatch');
    if (!release.isDraft) {
      console.log(`::notice::${tag} already published, keeping existing installers.`);
      return;
    }
  }
  const assets = plan.files.slice(0, -2).map(name => path.join(directory, name));
  if (!existing) {
    run(['release','create',tag,...assets,'--draft','--title',title,'--notes',title,'--prerelease='+beta]);
  } else {
    run(['release','upload',tag,...assets,'--clobber']);
  }

  // Legacy clients read the newest release regardless of architecture. Include peers
  // already published for this exact version without waiting for another runner.
  const manifest = structuredClone(plan.manifest);
  for (const platform of Object.keys(targets)) {
    if (platform === plan.platform) continue;
    const peer = describe(platform, version);
    try {
      const info = run(['release','view',peer.tag,'--json','isDraft,isPrerelease'], true);
      if (!info) continue;
      const release = JSON.parse(info);
      if (release.isDraft || release.isPrerelease !== beta) continue;
      const data = JSON.parse(run(['release','download',peer.tag,'--pattern','latest.json','--output','-']));
      const entry = data.platforms?.[peer.key];
      if (data.version === version && entry?.url === peer.url && typeof entry.signature === 'string' && entry.signature.trim()) {
        manifest.platforms[peer.key] = entry;
      }
    } catch {
      console.log(`::warning::Could not include optional legacy metadata for ${peer.tag}.`);
    }
  }
  const metadata = metadataNames.map(name => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
    return file;
  });
  run(['release','upload',tag,...metadata,'--clobber']);
  run(['release','edit',tag,'--draft=false','--prerelease='+beta,'--latest='+!beta]);
  console.log(`Published ${title}: https://github.com/${repo}/releases/tag/${tag}`);
}

// Run once after the matrix. Only the owning release supplies its platform's
// signature. A peer's snapshot may predate another runner's publication.
export function syncManifests(version, channel, directory, run = gh) {
  if (!['stable','beta'].includes(channel) || /INDEV$/i.test(version)) throw new Error('Invalid channel');
  const releases = [];
  const platforms = {};
  const read = (tag, name) => JSON.parse(run(['release','download',tag,'--pattern',name,'--output','-']));
  for (const platform of Object.keys(targets)) {
    const target = describe(platform, version);
    const {tag, key} = target;
    const info = run(['release','view',tag,'--json','name,isDraft,isPrerelease,assets'], true);
    if (!info) continue;
    const release = JSON.parse(info);
    if (release.isDraft || release.isPrerelease !== (channel === 'beta')) continue;
    const uploaded = new Set(release.assets.filter(a => a.state === 'uploaded' && a.size > 0).map(a => a.name));
    if (release.name !== target.title || !target.files.slice(0,-2).every(name => uploaded.has(name))) {
      throw new Error(`Incomplete or unexpected release: ${tag}`);
    }
    // Keep the aliases as recovery copies if a previous upload was interrupted.
    const copies = new Map();
    for (const name of metadataNames) {
      if (uploaded.has(name)) copies.set(name, read(tag, name));
    }
    const manifest = copies.values().next().value;
    const entry = manifest?.platforms?.[key];
    if (manifest?.version !== version || entry?.url !== target.url ||
        typeof entry.signature !== 'string' || !entry.signature.trim()) {
      throw new Error(`Invalid update metadata for ${tag}`);
    }
    platforms[key] = {url:target.url, signature:entry.signature};
    releases.push({tag, manifest, copies});
  }
  if (!releases.length) throw new Error(`No published installers for ${version} (${channel})`);

  // Validate every source before writing. Never replace an installer or erase
  // a known platform because a transient API lookup failed to return its tag.
  for (const {manifest} of releases) {
    if (Object.keys(manifest.platforms).some(key => !Object.hasOwn(platforms, key))) {
      throw new Error('Refusing to drop an existing platform from the update manifest');
    }
  }
  const combined = {...releases[0].manifest, platforms};
  const work = fs.mkdtempSync(path.join(directory, 'update-manifests-'));
  for (const name of metadataNames) {
    fs.writeFileSync(path.join(work, name), JSON.stringify(combined, null, 2) + '\n');
  }
  const failures = [];
  for (const {tag, copies} of releases) {
    try {
      for (const name of metadataNames) {
        if (isDeepStrictEqual(copies.get(name), combined)) continue;
        run(['release','upload',tag,path.join(work, name),'--clobber']);
        if (!isDeepStrictEqual(read(tag, name), combined)) throw new Error(`Verification failed: ${tag}/${name}`);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Manifest synchronization incomplete');
  console.log(`Synchronized ${version}: ${Object.keys(platforms).join(', ')}`);
}
