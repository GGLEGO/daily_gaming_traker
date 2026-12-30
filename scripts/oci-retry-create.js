// Oracle Cloud Always Free VM(VM.Standard.A1.Flex) 생성을 OCI CLI 로 몇 분마다 자동 재시도한다.
// "Out of capacity" 로 거부되면 기다렸다가 다시 시도하고, 성공하면 공인 IP 를 출력하고 끝난다.
//   npm run oci:retry
//   npm run oci:retry -- --dry-run     # 실제 생성 없이 OCID 조회까지만 해 본다
//
// 준비물 (한 번만):
//   1. OCI CLI 설치 (PowerShell):
//        Set-ExecutionPolicy RemoteSigned -Scope CurrentUser
//        iex ((New-Object System.Net.WebClient).DownloadString('https://raw.githubusercontent.com/oracle/oci-cli/master/scripts/install/install.ps1'))
//   2. API 키 설정:  oci setup config
//        → 콘솔 우상단 프로필 → My profile → API keys → Add API key 로 공개키(.pem) 등록
//        → ~/.oci/config 의 [DEFAULT] 에 user / tenancy / region(ap-tokyo-1) / key_file 이 들어가면 끝
//   3. 확인:  oci iam region list   (표가 나오면 인증 OK)
//
// 설정은 환경변수(.env 포함)로 바꿀 수 있다. 기본값은 콘솔에서 쓰던 값과 같다.
//   OCI_COMPARTMENT_ID   컴파트먼트 OCID. 비우면 ~/.oci/config 의 tenancy(루트)를 쓴다
//   OCI_SUBNET_NAME      서브넷 표시 이름 (기본 subnet-20261014-1945)   또는 OCI_SUBNET_ID 로 OCID 직접 지정
//   OCI_DISPLAY_NAME     인스턴스 이름 (기본 dgt-server)
//   OCI_SHAPE            기본 VM.Standard.A1.Flex
//   OCI_OCPUS / OCI_MEMORY_GB   기본 1 / 6  (Always Free 한도: 합산 4 OCPU / 24GB)
//   OCI_IMAGE_OS / OCI_IMAGE_OS_VERSION   기본 "Canonical Ubuntu" / "24.04"   또는 OCI_IMAGE_ID
//   OCI_SSH_PUBKEY_FILE  기본 ~/.ssh/id_ed25519.pub
//   OCI_RETRY_MINUTES    재시도 간격(분), 기본 3.  OCI_MAX_ATTEMPTS 를 주면 그 횟수 뒤 포기 (기본 무제한)
//   OCI_CLI_PROFILE      ~/.oci/config 프로필 (기본 DEFAULT),  OCI_REGION 으로 리전 강제 가능
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

require('../config'); // 프로젝트 루트의 .env 를 읽어 환경변수로 올린다 (config.js 와 같은 방식)

const DRY_RUN = process.argv.includes('--dry-run');
const env = (k, d) => (process.env[k] && process.env[k].trim()) || d;
const cfg = {
  profile: env('OCI_CLI_PROFILE', 'DEFAULT'),
  region: env('OCI_REGION', ''),
  compartmentId: env('OCI_COMPARTMENT_ID', ''),
  subnetId: env('OCI_SUBNET_ID', ''),
  subnetName: env('OCI_SUBNET_NAME', 'subnet-20261014-1945'),
  displayName: env('OCI_DISPLAY_NAME', 'dgt-server'),
  shape: env('OCI_SHAPE', 'VM.Standard.A1.Flex'),
  ocpus: Number(env('OCI_OCPUS', '1')),
  memoryGb: Number(env('OCI_MEMORY_GB', '6')),
  imageId: env('OCI_IMAGE_ID', ''),
  imageOs: env('OCI_IMAGE_OS', 'Canonical Ubuntu'),
  imageOsVersion: env('OCI_IMAGE_OS_VERSION', '24.04'),
  sshPubKeyFile: env('OCI_SSH_PUBKEY_FILE', path.join(os.homedir(), '.ssh', 'id_ed25519.pub')),
  retryMinutes: Number(env('OCI_RETRY_MINUTES', '3')),
  maxAttempts: Number(env('OCI_MAX_ATTEMPTS', '0')) || Infinity,
};

const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'oci-retry.log');
const RESULT_FILE = path.join(LOG_DIR, 'oci-instance.json');
const TMP_DIR = path.join(os.tmpdir(), 'dgt-oci-retry');

const ts = () => new Date().toLocaleString('ko-KR', { hour12: false });
function log(msg) {
  const line = `[${ts()}] ${msg}`;
  console.log(line);
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) { /* 로그 실패는 무시 */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- OCI CLI 호출 --------------------------------------------------------
// 인자를 배열로 넘기고 셸을 거치지 않아 Windows 따옴표 문제를 피한다.
// JSON 이 필요한 파라미터는 파일로 써서 file:// 로 넘긴다.
function oci(args, { allowFail = false } = {}) {
  const full = ['--profile', cfg.profile, '--output', 'json', ...(cfg.region ? ['--region', cfg.region] : []), ...args];
  let r = spawnSync('oci', full, { encoding: 'utf8', windowsHide: true });
  if (r.error && r.error.code === 'ENOENT' && process.platform === 'win32') {
    // oci 가 .cmd/.bat 래퍼로만 잡히는 환경 대비 (셸을 거치므로 공백 있는 인자는 직접 따옴표로 감싼다)
    const quoted = full.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
    r = spawnSync(['oci', ...quoted].join(' '), { encoding: 'utf8', windowsHide: true, shell: true });
  }
  if (r.error && r.error.code === 'ENOENT') {
    throw new Error('oci 명령을 찾을 수 없습니다. OCI CLI 를 설치하고 새 터미널에서 다시 실행하세요 (파일 상단 준비물 참고).');
  }
  const out = { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json: null };
  if (out.stdout.trim()) { try { out.json = JSON.parse(out.stdout); } catch (e) { /* JSON 아님 */ } }
  if (r.status !== 0 && !allowFail) {
    throw new Error(`oci ${args.slice(0, 3).join(' ')} 실패 (exit ${r.status})\n${out.stderr.trim() || out.stdout.trim()}`);
  }
  return out;
}

function jsonFileArg(name, value) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const p = path.join(TMP_DIR, `${name}.json`);
  fs.writeFileSync(p, JSON.stringify(value));
  return 'file://' + p.replace(/\\/g, '/');
}

function readOciConfig() {
  const p = path.join(os.homedir(), '.oci', 'config');
  if (!fs.existsSync(p)) throw new Error(`${p} 가 없습니다. 먼저 \`oci setup config\` 를 실행하세요.`);
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
  let cur = null; const sections = {};
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { cur = sec[1]; sections[cur] = {}; continue; }
    const kv = line.match(/^([^=]+)=(.*)$/);
    if (kv && cur) sections[cur][kv[1].trim()] = kv[2].trim();
  }
  const s = sections[cfg.profile];
  if (!s) throw new Error(`~/.oci/config 에 [${cfg.profile}] 프로필이 없습니다.`);
  return s;
}

// ---- OCID 조회 -------------------------------------------------------------
function resolveTargets() {
  const ociCfg = readOciConfig();
  if (!cfg.region) cfg.region = ociCfg.region || '';
  const compartmentId = cfg.compartmentId || ociCfg.tenancy;
  if (!compartmentId) throw new Error('컴파트먼트 OCID 를 알 수 없습니다. OCI_COMPARTMENT_ID 를 지정하세요.');
  log(`리전 ${cfg.region || '(config 기본)'} / 컴파트먼트 ${compartmentId.slice(0, 28)}...`);

  const ads = oci(['iam', 'availability-domain', 'list', '--compartment-id', compartmentId]).json.data || [];
  if (!ads.length) throw new Error('가용 도메인을 찾지 못했습니다.');
  const adNames = ads.map((a) => a.name);
  log(`가용 도메인 ${adNames.length}개: ${adNames.join(', ')}`);

  let subnetId = cfg.subnetId;
  if (!subnetId) {
    const subnets = oci(['network', 'subnet', 'list', '--compartment-id', compartmentId, '--display-name', cfg.subnetName]).json.data || [];
    if (!subnets.length) throw new Error(`서브넷 "${cfg.subnetName}" 을 찾지 못했습니다. 콘솔의 VCN → Subnets 이름을 OCI_SUBNET_NAME 에 넣으세요.`);
    subnetId = subnets[0].id;
  }
  log(`서브넷 ${subnetId.slice(0, 30)}...`);

  let imageId = cfg.imageId;
  if (!imageId) {
    const images = oci(['compute', 'image', 'list', '--compartment-id', compartmentId,
      '--operating-system', cfg.imageOs, '--operating-system-version', cfg.imageOsVersion,
      '--shape', cfg.shape, '--sort-by', 'TIMECREATED', '--sort-order', 'DESC']).json.data || [];
    // "Minimal" 이미지는 제외하고 가장 최근 빌드를 고른다
    const pick = images.find((i) => !/minimal/i.test(i['display-name'])) || images[0];
    if (!pick) throw new Error(`${cfg.imageOs} ${cfg.imageOsVersion} (${cfg.shape}) 이미지를 찾지 못했습니다.`);
    imageId = pick.id;
    log(`이미지 ${pick['display-name']}`);
  }

  if (!fs.existsSync(cfg.sshPubKeyFile)) throw new Error(`SSH 공개키 ${cfg.sshPubKeyFile} 가 없습니다. ssh-keygen -t ed25519 로 만들거나 OCI_SSH_PUBKEY_FILE 을 지정하세요.`);
  const sshKey = fs.readFileSync(cfg.sshPubKeyFile, 'utf8').trim();

  return { compartmentId, adNames, subnetId, imageId, sshKey };
}

// ---- 생성 시도 -------------------------------------------------------------
function classifyError(text) {
  const t = text || '';
  if (/Out of capacity|OutOfCapacity|out of host capacity/i.test(t)) return 'capacity';
  if (/TooManyRequests|429/i.test(t)) return 'throttle';
  if (/InternalError|500|503|timed out|Connection|Max retries/i.test(t)) return 'transient';
  if (/LimitExceeded|service limit/i.test(t)) return 'limit';
  if (/NotAuthenticated|NotAuthorized|401|403|InvalidParameter|400/i.test(t)) return 'fatal';
  return 'unknown';
}

function tryLaunch(t, adName) {
  const args = ['compute', 'instance', 'launch',
    '--compartment-id', t.compartmentId,
    '--availability-domain', adName,
    '--shape', cfg.shape,
    '--shape-config', jsonFileArg('shape-config', { ocpus: cfg.ocpus, memoryInGBs: cfg.memoryGb }),
    '--image-id', t.imageId,
    '--subnet-id', t.subnetId,
    '--assign-public-ip', 'true',
    '--display-name', cfg.displayName,
    '--metadata', jsonFileArg('metadata', { ssh_authorized_keys: t.sshKey }),
  ];
  const r = oci(args, { allowFail: true });
  if (r.status === 0 && r.json && r.json.data && r.json.data.id) return { ok: true, instance: r.json.data };
  const text = (r.stderr + '\n' + r.stdout).trim();
  return { ok: false, kind: classifyError(text), text };
}

async function waitForRunning(instanceId) {
  log('인스턴스가 만들어졌습니다. RUNNING 상태가 될 때까지 기다립니다...');
  for (let i = 0; i < 60; i++) {
    const r = oci(['compute', 'instance', 'get', '--instance-id', instanceId], { allowFail: true });
    const state = r.json && r.json.data && r.json.data['lifecycle-state'];
    if (state === 'RUNNING') return true;
    if (state === 'TERMINATED' || state === 'TERMINATING') throw new Error(`인스턴스가 ${state} 상태가 됐습니다.`);
    await sleep(10000);
  }
  return false;
}

async function publicIpOf(instanceId, compartmentId) {
  for (let i = 0; i < 12; i++) {
    const r = oci(['compute', 'instance', 'list-vnics', '--instance-id', instanceId, '--compartment-id', compartmentId], { allowFail: true });
    const vnics = (r.json && r.json.data) || [];
    const ip = vnics.map((v) => v['public-ip']).find(Boolean);
    if (ip) return ip;
    await sleep(5000);
  }
  return null;
}

async function main() {
  log(`=== OCI 생성 재시도 시작: ${cfg.shape} ${cfg.ocpus} OCPU / ${cfg.memoryGb}GB, 간격 ${cfg.retryMinutes}분${DRY_RUN ? ' (dry-run)' : ''} ===`);
  const t = resolveTargets();
  if (DRY_RUN) { log('dry-run: 조회만 하고 끝냅니다. 위 값이 맞으면 --dry-run 없이 실행하세요.'); return; }

  let attempt = 0;
  for (;;) {
    attempt += 1;
    let throttled = false;
    for (const ad of t.adNames) {
      const res = tryLaunch(t, ad);
      if (res.ok) {
        const inst = res.instance;
        log(`성공! 인스턴스 ${inst['display-name']} (${inst.id}) @ ${ad}`);
        const running = await waitForRunning(inst.id);
        const ip = await publicIpOf(inst.id, t.compartmentId);
        const result = { instanceId: inst.id, displayName: inst['display-name'], availabilityDomain: ad, shape: cfg.shape, ocpus: cfg.ocpus, memoryGb: cfg.memoryGb, publicIp: ip, running, createdAt: new Date().toISOString() };
        fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
        console.log('\n==============================================');
        console.log(`  공인 IP: ${ip || '(아직 없음 — 콘솔에서 확인)'}`);
        console.log(`  접속:    ssh ubuntu@${ip || '<IP>'}`);
        console.log(`  상태:    ${running ? 'RUNNING' : '아직 기동 중'}`);
        console.log('==============================================');
        console.log(`자세한 정보: ${RESULT_FILE}\n다음 단계: DEPLOY.md 1단계의 방화벽 열기 → 2단계 서버 세팅`);
        return;
      }
      const lines = res.text.split('\n');
      const first = lines.find((l) => /"message"/.test(l)) || lines.find((l) => /Out of capacity|Error/i.test(l)) || lines[0];
      log(`시도 ${attempt} @ ${ad}: ${res.kind} — ${first.replace(/^\s*"message":\s*/, '').trim().slice(0, 200)}`);
      if (res.kind === 'fatal' || res.kind === 'limit') {
        console.error('\n재시도해도 해결되지 않는 오류라 멈춥니다. 전체 메시지:\n' + res.text);
        process.exitCode = 1;
        return;
      }
      if (res.kind === 'throttle') throttled = true;
      if (res.kind === 'unknown' && attempt === 1) {
        console.error('\n처음 보는 오류입니다. 전체 메시지:\n' + res.text + '\n(용량 문제가 아니면 Ctrl+C 로 멈추세요. 계속 재시도합니다.)');
      }
    }
    if (attempt >= cfg.maxAttempts) { log(`최대 시도 횟수(${cfg.maxAttempts})에 도달해 멈춥니다.`); process.exitCode = 2; return; }
    const waitMin = throttled ? cfg.retryMinutes * 2 : cfg.retryMinutes; // 429 를 받았으면 두 배로 쉰다
    await sleep(waitMin * 60 * 1000);
  }
}

main().catch((e) => { log(`오류: ${e.message}`); process.exitCode = 1; });
