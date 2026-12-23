#!/usr/bin/env node
/**
 * 一键把当前仓库推送到 GitHub（自动建私有仓库 + git push）。
 *
 * 用法（非交互）：
 *   GITHUB_TOKEN=ghp_xxx node push-to-github.js
 *   GITHUB_TOKEN=github_pat_xxx GITHUB_REPO=ops-platform node push-to-github.js
 * 交互：node push-to-github.js，按提示粘贴令牌。
 *
 * 环境变量：
 *   GITHUB_TOKEN      Personal Access Token（必需，也可交互输入）
 *   GITHUB_USER       GitHub 用户名（不填则调 /user 自动获取）
 *   GITHUB_REPO       仓库名，默认 ascend-fae-platform
 *   GITHUB_PRIVATE    0 = 公开，默认 1 = 私有
 *   GITHUB_INSECURE   1 = curl/git 跳过 TLS 校验（企业代理自签证书环境用）
 *   GITHUB_REPO_EXISTS 1 = 跳过建仓，直接推送到已有仓库（fine-grained PAT 常用）
 *
 * 令牌权限要求：
 *   classic PAT (ghp_)：勾选 repo，可自动建仓 + 推送
 *   fine-grained PAT (github_pat_)：Repository access 选中目标仓库，
 *     Permissions 里 Contents 设为 Read and write；无建仓能力，
 *     请配合 GITHUB_REPO_EXISTS=1 推到已存在的仓库。
 *
 * 令牌只用于本次 API 调用与 git 的 http.extraheader，不会写入 .git/config 或任何文件。
 * 令牌生成：https://github.com/settings/tokens/new
 * fine-grained 令牌管理：https://github.com/settings/personal-access-tokens
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const readline = require('readline');

const REPO = process.env.GITHUB_REPO || 'ascend-fae-platform';
const PRIVATE = process.env.GITHUB_PRIVATE !== '0';
const INSECURE = process.env.GITHUB_INSECURE === '1';
const SKIP_CREATE = process.env.GITHUB_REPO_EXISTS === '1';
const TMP = path.join(os.tmpdir(), 'fae-gh-' + process.pid + '.json');

function api(method, apiPath, token, body) {
  const args = ['-s', '-m', '30', '-X', method, '-o', TMP, '-w', '%{http_code}',
    '-H', 'Authorization: Bearer ' + token,
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28'];
  if (INSECURE) args.unshift('-k');
  if (body) args.push('-H', 'Content-Type: application/json', '-d', JSON.stringify(body));
  args.push('https://api.github.com' + apiPath);
  const r = spawnSync('curl', args, { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    return { status: 0, body: { message: 'curl 调用失败：' + (r.error ? r.error.message : r.stderr) } };
  }
  let json = {};
  try { json = JSON.parse(fs.readFileSync(TMP, 'utf8') || '{}'); } catch (_) {}
  try { fs.unlinkSync(TMP); } catch (_) {}
  return { status: parseInt(String(r.stdout).trim(), 10) || 0, body: json };
}

function git(args, opts) {
  const env = Object.assign({}, process.env);
  if (INSECURE) env.GIT_SSL_NO_VERIFY = '1';
  return spawnSync('git', args, Object.assign({ stdio: 'inherit', env }, opts || {}));
}

function ask(q, silent) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (silent && process.stdin.isTTY) {
      process.stdout.write(q);
      let s = '';
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', function onData(c) {
        const ch = c.toString();
        if (ch === '\r' || ch === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.removeListener('data', onData);
          process.stdout.write('\n');
          rl.close();
          resolve(s.trim());
        } else if (ch === '\u0003') {
          process.exit(1);
        } else if (ch === '\b' || ch === '\u007f') {
          s = s.slice(0, -1);
        } else {
          s += ch;
        }
      });
    } else {
      rl.question(q, a => { rl.close(); resolve(a.trim()); });
    }
  });
}

(async () => {
  let token = process.env.GITHUB_TOKEN || '';
  if (!token) token = await ask('GitHub Personal Access Token (输入不回显): ', true);
  if (!token) { console.error('未输入令牌，已取消。'); process.exit(1); }

  console.log('\n[1/4] 校验令牌...');
  const me = await api('GET', '/user', token);
  if (me.status !== 200) {
    console.error('令牌无效或网络不通：HTTP ' + me.status + ' ' + (me.body.message || ''));
    console.error('若处于企业代理环境，加 GITHUB_INSECURE=1 重试。');
    process.exit(1);
  }
  const user = process.env.GITHUB_USER || me.body.login;
  console.log('      账号：' + user);

  console.log('[2/4] 确认仓库 ' + user + '/' + REPO + '...');
  if (SKIP_CREATE) {
    console.log('      跳过建仓，使用已有仓库');
  } else {
    const created = await api('POST', '/user/repos', token, {
      name: REPO,
      private: PRIVATE,
      description: 'Ascend FAE 算力运维平台：设备/模型/排查、SSH 流式执行、AISBench 精度与性能测试',
      has_issues: true,
      has_wiki: false
    });
    if (created.status === 201) console.log('      已创建（' + (PRIVATE ? '私有' : '公开') + '）');
    else if (created.status === 422) console.log('      仓库已存在，直接推送');
    else {
      // fine-grained PAT 无建仓权限（403）：检查仓库是否已存在，存在则继续推送
      const check = await api('GET', '/repos/' + user + '/' + REPO, token);
      if (check.status === 200) {
        console.log('      无建仓权限（fine-grained PAT），改用已有仓库');
      } else {
        console.error('创建仓库失败：HTTP ' + created.status + ' ' + (created.body.message || ''));
        console.error('提示：fine-grained PAT 不能建仓，请先用 https://github.com/new 手工建仓，');
        console.error('      然后加 GITHUB_REPO_EXISTS=1 重试；或换 classic PAT 并勾选 repo。');
        process.exit(1);
      }
    }
  }

  console.log('[3/4] 设置远端 origin...');
  git(['remote', 'remove', 'origin'], { stdio: 'ignore' });
  const url = 'https://github.com/' + user + '/' + REPO + '.git';
  const r = git(['remote', 'add', 'origin', url]);
  if (r.status !== 0) process.exit(r.status || 1);

  console.log('[4/4] 推送 main 分支...');
  const basic = Buffer.from('x-access-token:' + token).toString('base64');
  const p = git(['-c', 'http.extraheader=AUTHORIZATION: basic ' + basic, 'push', '-u', 'origin', 'main']);
  if (p.status !== 0) {
    console.error('\n推送失败（403 通常是令牌权限不足）。');
    console.error('  classic PAT：需勾选 repo');
    console.error('  fine-grained PAT：Repository access 选中该仓库，Permissions → Contents = Read and write');
    process.exit(p.status || 1);
  }

  console.log('\n完成：https://github.com/' + user + '/' + REPO);
  console.log('提示：令牌未写入任何文件；如不再需要，建议到 GitHub Settings 撤销该 PAT。');
})().catch(e => { console.error('出错：', e.message); process.exit(1); });
