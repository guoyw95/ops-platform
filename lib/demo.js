/**
 * 演示模式：不连服务器时返回贴近真实的样例输出，便于演示与培训
 */

const NPU_SMI = `+------------------------------------------------------------------------------------------------+
| npu-smi 24.1.0                   Version: 24.1.0                                               |
+---------------------------+---------------+----------------------------------------------------+
| NPU   Name                | Health        | Power(W)    Temp(C)           Hugepages-Usage(page)|
| Chip                      | Bus-Id        | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
+===========================+===============+====================================================+
| 0     910C                | OK            | 318.5       46                0    / 0             |
| 0                         | 0000:C1:00.0  | 0           0    / 0          1024 / 65536         |
+---------------------------+---------------+----------------------------------------------------+
| 1     910C                | OK            | 315.2       47                0    / 0             |
| 0                         | 0000:C2:00.0  | 0           0    / 0          1024 / 65536         |
+---------------------------+---------------+----------------------------------------------------+
| 2     910C                | OK            | 320.1       45                0    / 0             |
| 0                         | 0000:C3:00.0  | 0           0    / 0          1024 / 65536         |
+---------------------------+---------------+----------------------------------------------------+
| 3     910C                | OK            | 317.8       46                0    / 0             |
| 0                         | 0000:C4:00.0  | 0           0    / 0          1024 / 65536         |
+---------------------------+---------------+----------------------------------------------------+
| 4     910C                | OK            | 319.0       47                0    / 0             |
| 5     910C                | OK            | 316.4       46                0    / 0             |
| 6     910C                | OK            | 318.2       45                0    / 0             |
| 7     910C                | OK            | 321.6       48                0    / 0             |
+---------------------------+---------------+----------------------------------------------------+
| NPU     Chip              | Process id    | Process name             | Process memory(MB)      |
+===========================+===============+====================================================+
| No running processes found in NPU 0 - 7                                                        |
+================================================================================================+`;

const VERSION = `# driver
Version=24.1.0
Innerversion=24.1.0.3
package_version=24.1.0.3
# firmware
Version=7.5.0.5.220
# toolkit
Version=8.2.RC1
CANN_VERSION=8.2.RC1
# nnal
Version=8.2.RC1
# python
torch 2.7.1
torch_npu 2.7.1`;

const DOCKER = `Docker version 26.1.3, build b72abbb
26.1.3
CONTAINER ID   IMAGE                             STATUS          PORTS                    NAMES
9f21c7d4b8a1   mindie:2.0.T3-800I-A3             Up 3 hours      0.0.0.0:8000->8000/tcp   deepseek-v4-flash
5c7e1a9d0b33   vllm-ascend:0.9.0                 Up 5 days                                qwen3-235b`;

function lsDemo(p) {
  const base = p.replace(/\/+$/, '') || '/';
  const common = [
    ['..', true, 4096], ['.', true, 4096]
  ];
  let entries;
  if (/model|weight|ckpt|data/i.test(base)) {
    entries = [
      ['config.json', false, 1024],
      ['generation_config.json', false, 256],
      ['tokenizer.json', false, 11400000],
      ['tokenizer_config.json', false, 2048],
      ['model-00001-of-00008.safetensors', false, 48000000000],
      ['model-00002-of-00008.safetensors', false, 48000000000],
      ['model.safetensors.index.json', false, 96000]
    ];
  } else {
    entries = [
      ['models', true, 4096], ['data', true, 4096], ['MindSpeed-LLM', true, 4096],
      ['logs', true, 4096], ['start-ds.sh', false, 3200], ['README.md', false, 1024]
    ];
  }
  return entries.map(([name, dir, size]) => `${dir ? 'd' : 'f'}\t${size}\t${name}`).join('\n');
}

function demoOutput(script) {
  if (script.startsWith('ls:')) return '__PATH__' + script.slice(3) + '\n' + lsDemo(script.slice(3));

  const blocks = [];
  if (/npu-smi info -l/.test(script)) blocks.push('NPU ID                         : 0\nChip Count                     : 1\nNPU Name                       : 910C\nDevice Count                   : 8\nProduct Name                   : Atlas 800I A3');
  if (/npu-smi info/.test(script) && !/npu-smi info -l/.test(script)) blocks.push(NPU_SMI);
  if (/version\.info|version\.cfg|torch_npu|torch\.__version__/.test(script)) blocks.push(VERSION);
  if (/docker/.test(script)) blocks.push(DOCKER);
  if (/free -[gh]/.test(script)) blocks.push('               total        used        free      shared  buff/cache   available\nMem:           2011         286        1203          12         521        1690\nSwap:             0           0           0');
  if (/df -h/.test(script)) blocks.push('Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p2  3.5T  1.2T  2.1T  37% /\n/dev/nvme1n1    7.0T  5.6T  1.1T  84% /data');
  if (/msprof/.test(script)) blocks.push('[INFO] msprof start profiling, output=./fae_prof\n[INFO] collect ai core / runtime api / task time\n[INFO] profiling finished, data saved to ./fae_prof/PROF_0001\n[INFO] 建议执行: msprof --export=on --output=./fae_prof');
  if (/tail|docker logs/.test(script)) blocks.push('[2026-11-12 10:21:03] INFO  engine ready, model=DeepSeek-V4-Flash-w8a8\n[2026-11-12 10:21:03] INFO  listening on 0.0.0.0:8000\n[2026-11-12 10:21:09] INFO  prefill batch=1 seq=2048 ttft=412ms\n[2026-11-12 10:21:11] INFO  decode throughput=118.6 tok/s');
  if (/curl/.test(script)) blocks.push('{"id":"chatcmpl-demo","object":"chat.completion","model":"dsv4","choices":[{"index":0,"message":{"role":"assistant","content":"昇腾 NPU 已完成环境检查，推理服务运行正常。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":48,"completion_tokens":23,"total_tokens":71}}');
  if (/id -nG|group/.test(script)) blocks.push('fae adm cdrom sudo dip plugdev docker');
  if (/ip -4|hostname -I|ip route/.test(script)) blocks.push('enp189s0f0    192.168.20.11/24\nlo            127.0.0.1/8');
  if (/du -sh/.test(script)) blocks.push('58G\t/data/models/DeepSeek-V4-Flash-w8a8');
  if (/ls -1|find/.test(script) && !/npu-smi/.test(script)) blocks.push(lsDemo('/data/models'));
  if (!blocks.length) blocks.push('（演示模式）命令已执行，未产生输出。');

  return blocks.join('\n\n');
}

module.exports = { demoOutput };
