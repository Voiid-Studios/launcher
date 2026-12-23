import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {distributionFiles, platformPlan, publishPlatform, syncManifests} from './platform-release.mjs';

const targets = [
  ['windows-x64','windows-x86_64','wx','Windows (x86-64)'],
  ['windows-arm64','windows-aarch64','wa','Windows (ARM64)'],
  ['macos-x64','darwin-x86_64','mx','MacOS (x86-64)'],
  ['macos-arm64','darwin-aarch64','ma','MacOS (arm64)'],
];

function fixture(t, [platform, key], version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-parts-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const names = distributionFiles(version, platform);
  const archive = names.find(name => name.endsWith('.exe') || name.endsWith('.tar.gz'));
  const url = `https://github.com/Voiid-Studios/launcher/releases/download/v${version}/${encodeURIComponent(archive)}`;
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'fixture');
  fs.writeFileSync(path.join(dir, names.at(-1)), JSON.stringify({
    version, platforms: {[key]: {signature:'fixture', url}},
  }));
  return dir;
}

for (const target of targets) {
  const [platform,key,prefix,label] = target;
  for (const beta of [false,true]) {
    const version = beta ? '26.12.5-PTB' : '26.12.5';
    test('publish ' + prefix + version + ' independently', t => {
      const dir = fixture(t, target, version);
      const plan = platformPlan(dir, platform, version);
      assert.equal(plan.tag, prefix + version);
      assert.equal(plan.title, label + ' ' + version);
      const calls = [];
      publishPlatform(plan, beta ? 'beta' : 'stable', args => {
        if (args[1] === 'view') return null;
        calls.push(args);
      });
      assert.deepEqual(calls.map(args => args[1]), ['create','upload','edit']);
      assert.ok(calls.every(args => args[2] === plan.tag));
      assert.ok(calls[0].includes('--draft') && calls[0].includes(plan.title));
      assert.ok(!calls.flat().some(arg => arg.endsWith('.sig')));
      assert.ok(calls[2].includes('--latest=' + !beta));
      assert.ok(calls[2].includes('--prerelease=' + beta));
      const manifest = JSON.parse(fs.readFileSync(path.join(dir,'latest.json')));
      assert.deepEqual(Object.keys(manifest.platforms),[key]);
      assert.ok(manifest.platforms[key].url.includes('/download/' + plan.tag + '/'));
    });
  }
}

test('invalid signature and empty files prevent upload', t => {
  const dir = fixture(t, targets[0], '1.0.0');
  const [exe,sig] = distributionFiles('1.0.0','windows-x64');
  fs.writeFileSync(path.join(dir,sig),'other');
  assert.throws(() => platformPlan(dir,'windows-x64','1.0.0'));
  fs.writeFileSync(path.join(dir,exe),'');
  assert.throws(() => platformPlan(dir,'windows-x64','1.0.0'));
});

test('published tags are immutable on retries', t => {
  const plan = platformPlan(fixture(t,targets[0],'1.0.0'),'windows-x64','1.0.0');
  publishPlatform(plan,'stable', args => {
    assert.equal(args[1],'view');
    return JSON.stringify({isDraft:false,isPrerelease:false,name:plan.title});
  });
});

test('old launchers can see previously released peers of the same version', t => {
  const [win,mac] = targets.slice(0,2).map(target => platformPlan(fixture(t,target,'1.0.0'),target[0],'1.0.0'));
  publishPlatform(mac,'stable',args => {
    if (args[2] !== win.tag) return null;
    return JSON.stringify(args[1] === 'view' ? {isDraft:false,isPrerelease:false} : win.manifest);
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(mac.directory,'latest.json')));
  assert.deepEqual(manifest.platforms,{...win.manifest.platforms,...mac.manifest.platforms});
});

function concurrentReleases(t) {
  const plans = targets.map(target => platformPlan(fixture(t,target,'26.12.5'),target[0],'26.12.5'));
  const names = ['latest.json','latest-macos.json','latest-macos-arm64.json'];
  const releases = new Map(), uploads = [];
  for (const plan of plans) {
    plan.manifest.platforms[plan.key].signature = 'sig-' + plan.tag;
    // Other runners only saw Windows x64 when they prepared their own release.
    Object.assign(plan.manifest.platforms, plans[0].manifest.platforms);
    const copies = new Map(names.map(name => [name, JSON.stringify(plan.manifest)]));
    releases.set(plan.tag, {copies, name:plan.title, installers:plan.files.slice(0,-2)});
  }
  function run([command, action, tag, arg, name]) {
    assert.equal(command, 'release');
    const release = releases.get(tag);
    if (action === 'view') {
      if (!release) return null;
      const assets = [...release.installers,...release.copies.keys()].map(name => ({name,state:'uploaded',size:100}));
      return JSON.stringify({name:release.name, assets, isDraft:!!release.draft, isPrerelease:!!release.beta});
    }
    if (action === 'download') return release.copies.get(name);
    assert.equal(action,'upload');
    assert.ok(names.includes(path.basename(arg)));
    assert.equal(name,'--clobber');
    release.copies.set(path.basename(arg), fs.readFileSync(arg,'utf8'));
    uploads.push(tag);
  }
  return {plans,releases,uploads,run, sync: (mock = run) => syncManifests('26.12.5','stable',plans[0].directory,mock)};
}

test('concurrent platform publications converge for every possible latest tag and alias', t => {
  const {plans,releases,uploads,sync} = concurrentReleases(t);
  sync();
  for (const {copies} of releases.values()) {
    assert.equal(copies.size, 3);
    for (const raw of copies.values()) {
      const {platforms} = JSON.parse(raw);
      assert.equal(Object.keys(platforms).length,plans.length);
      for (const {tag,key,url} of plans) assert.deepEqual(platforms[key], {url,signature:'sig-'+tag});
    }
  }
  uploads.length = 0;
  sync();
  assert.equal(uploads.length,0);
});

for (const mode of ['missing','draft','beta']) {
  test('sync excludes a ' + mode + ' peer without blocking successful runners', t => {
    const {plans,releases,uploads,sync} = concurrentReleases(t);
    const excluded = plans[1].tag;
    if (mode === 'missing') releases.delete(excluded);
    else releases.get(excluded)[mode] = true;
    sync();
    assert.ok(!uploads.includes(excluded));
    const data = JSON.parse(releases.get(plans[0].tag).copies.get('latest.json'));
    assert.deepEqual(Object.keys(data.platforms), plans.filter(p => p.tag !== excluded).map(p => p.key));
  });
}

test('an interrupted replacement can be repaired using the remaining aliases', t => {
  const {plans,releases,sync,run} = concurrentReleases(t);
  const tag = plans[1].tag;
  assert.throws(() => sync(args => {
    if (args[1] === 'upload' && args[2] === tag) {
      releases.get(tag).copies.delete('latest.json');
      throw new Error('Network failure');
    }
    return run(args);
  }), /incomplete/);
  sync();
  assert.equal(releases.get(tag).copies.get('latest.json'), releases.get(plans[0].tag).copies.get('latest.json'));
});

test('invalid owner metadata fails before any writes', t => {
  const {plans,releases,uploads,sync} = concurrentReleases(t);
  releases.get(plans[2].tag).copies.set('latest.json',JSON.stringify(plans[1].manifest));
  assert.throws(sync,/Invalid update metadata/);
  assert.equal(uploads.length,0);
});

test('a transient missing tag cannot remove platforms already synchronized', t => {
  const {plans,releases,uploads,sync} = concurrentReleases(t);
  sync();
  uploads.length = 0;
  releases.delete(plans[2].tag);
  assert.throws(sync,/Refusing to drop/);
  assert.equal(uploads.length,0);
});
