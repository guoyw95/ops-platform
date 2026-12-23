/**
 * 昇腾排查规则库 & 调优建议引擎
 * 规则来源：昇腾 CANN / MindIE / MindSpeed 常见报错与官方排障实践
 */

const RULES = [
  {
    id: 'hccl-timeout',
    title: 'HCCL 集合通信超时',
    severity: 'high',
    pattern: /(HCCL[^\n]{0,60}(timeout|timed out|error code|EI0006|EI0002))|(wait[^\n]{0,30}timeout[^\n]{0,30}hccl)|(hccl[^\n]{0,30}(fail|abort))/i,
    reason: '多卡/多机通信超时。常见成因：HCCL_IF_IP 指定了错误网卡、对端端口不通（60000-60016）、各 rank 环境变量不一致、单步算子耗时过长触发看门狗、网络丢包或光模块异常。',
    checks: ['各节点 IP / 网卡', 'HCCL_IF_IP 配置', '端口连通性', 'rank 环境一致性'],
    fixes: [
      {
        name: '查看当前通信网卡与 IP',
        detail: '确认 HCCL_IF_IP 指向业务面网卡（多机场景不要用 docker0 / 管理网）',
        risk: 'low',
        script: `ip -4 -o addr show | awk '{print $2, $4}'\necho "---- HCCL 环境变量 ----"\nenv | grep -E '^HCCL_|^ASCEND_RT|^RANK' | sort`,
        verify: 'grep -E "HCCL_IF_IP" /etc/profile || echo "未在 profile 中固定，需在启动脚本导出"'
      },
      {
        name: '放宽容错与超时（大模型首步编译较慢时常用）',
        detail: '将连接/执行超时调大，并打开 HCCL 详细日志便于定位；写入当前 shell，不修改系统文件',
        risk: 'low',
        script: `cat > /tmp/fae_hccl_env.sh <<'EOF'
export HCCL_CONNECT_TIMEOUT=1200
export HCCL_EXEC_TIMEOUT=1800
export HCCL_ASYNC_ERROR_HANDLING=1
export ASCEND_GLOBAL_LOG_LEVEL=3
EOF
echo "已生成 /tmp/fae_hccl_env.sh，启动训练/推理前 source 它"`,
        verify: 'cat /tmp/fae_hccl_env.sh'
      },
      {
        name: '检查多机端口连通性',
        detail: 'HCCL 使用 60000 起的连续端口，跨机需放通；单机可跳过',
        risk: 'low',
        script: `for p in 60000 60001 60002 60010 60016; do timeout 2 bash -c "cat < /dev/null > /dev/tcp/127.0.0.1/$p" 2>/dev/null && echo "port $p open" || echo "port $p closed/idle"; done\necho "---- 防火墙 ----"\n(systemctl is-active firewalld 2>/dev/null || true); (getenforce 2>/dev/null || true)`,
        verify: 'ip route get 8.8.8.8 2>/dev/null | head -2'
      }
    ]
  },
  {
    id: 'npu-oom',
    title: 'NPU 显存不足（OOM）',
    severity: 'high',
    pattern: /(out of memory|OOM|NPU memory|device memory[^\n]{0,30}(not enough|exceed)|alloc[^\n]{0,40}failed[^\n]{0,20}memory|EZ9999[^\n]{0,80}memory)/i,
    reason: '单卡 HBM 不足以承载权重 / KV Cache / 中间激活。推理常见于 max_model_len、batch、TP 配置过大；训练常见于 MBS、序列长度、未开重计算。',
    checks: ['当前显存占用', '残留进程', '并行策略', '序列长度与 batch'],
    fixes: [
      {
        name: '查看显存占用与残留进程',
        detail: '确认是否为上一次任务未退出导致显存未释放',
        risk: 'low',
        script: `npu-smi info\n echo "---- 占用 NPU 的进程 ----"\nnpu-smi info -t proc-mem -i 0 2>/dev/null | head -20 || ps -ef | grep -E "python|mindie|vllm" | grep -v grep | head -20`,
        verify: 'npu-smi info | head -20'
      },
      {
        name: '推理侧降配（KV Cache 与 batch）',
        detail: '降低 max_model_len / max_batch_size，或提高 TP 分摊权重；立即可生效，无需改镜像',
        risk: 'medium',
        script: `echo "建议在启动脚本中调整："
echo "  --max-model-len 32768   # 由 128k 降低"
echo "  --max-num-seqs 8        # 限制并发"
echo "  --tensor-parallel-size 8"
echo "  --gpu-memory-utilization 0.9"
echo "或启用分页 KV Cache：--enable-prefix-caching / --kv-cache-dtype auto"`,
        verify: 'grep -rn "max-model-len\\|max-num-seqs" /root/.cache/*.sh 2>/dev/null | head'
      },
      {
        name: '训练侧降显存（重计算 + 梯度累积）',
        detail: '开启重计算与分布式优化器，降低单卡激活与优化器状态占用',
        risk: 'low',
        script: `cat <<'EOF'
在 MindSpeed-LLM 启动脚本中追加：
  --recompute-granularity full
  --recompute-method block
  --recompute-num-layers 1
  --use-distributed-optimizer
  --micro-batch-size 1
  --gradient-accumulation-steps 8
EOF`,
        verify: 'grep -E "recompute|distributed-optimizer" $(ls examples/mcore/*/*.sh 2>/dev/null | head -1) 2>/dev/null'
      }
    ]
  },
  {
    id: 'device-not-found',
    title: 'NPU 设备不可见 / 打开失败',
    severity: 'high',
    pattern: /(device not found|no[^\n]{0,20}npu[^\n]{0,20}(found|available)|failed to open[^\n]{0,20}davinci|drvMng|open device[^\n]{0,20}fail|Device ID[^\n]{0,20}invalid|limit of device)/i,
    reason: '进程看不到 NPU。容器场景多为未挂载 /dev/davinci*、缺少 ascend 驱动目录挂载；宿主机场景多为驱动未加载或 ASCEND_RT_VISIBLE_DEVICES 越界。',
    checks: ['宿主机 npu-smi', '容器设备挂载', '可见设备变量'],
    fixes: [
      {
        name: '宿主机侧确认卡在位与驱动加载',
        detail: '先区分是宿主机问题还是容器问题',
        risk: 'low',
        script: `npu-smi info -l 2>&1 | head -20\necho "---- 驱动模块 ----"\nlsmod | grep -E "davinci|drv_pcie_host" | head\necho "---- 设备节点 ----"\nls -l /dev/davinci* 2>/dev/null | head -20`,
        verify: 'npu-smi info | head -15'
      },
      {
        name: '容器内补齐设备与驱动挂载',
        detail: '推荐使用官方镜像的 docker run 模板，一次性挂全设备、驱动、dcmi、工具链目录',
        risk: 'medium',
        script: `cat <<'EOF'
标准挂载参数（重建容器时使用）：
  --device=/dev/davinci0 ... --device=/dev/davinci7
  --device=/dev/davinci_manager
  --device=/dev/devmm_svm
  --device=/dev/hisi_hdc
  -v /usr/local/dcmi:/usr/local/dcmi
  -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi
  -v /usr/local/Ascend/driver:/usr/local/Ascend/driver
  -v /etc/ascend_install.info:/etc/ascend_install.info
EOF`,
        verify: 'docker inspect $(docker ps --format "{{.Names}}" | head -1) --format "{{json .HostConfig.Devices}}" 2>/dev/null | head -c 600'
      },
      {
        name: '校正可见设备变量',
        detail: 'ASCEND_RT_VISIBLE_DEVICES 取值越界会被静默忽略或报错，8 卡机取 0-7',
        risk: 'low',
        script: `echo "当前值: \${ASCEND_RT_VISIBLE_DEVICES:-<未设置>}"\nCARD_NUM=$(npu-smi info -l 2>/dev/null | grep -c "NPU ID" || echo 0)\necho "检测到卡数: $CARD_NUM"\necho "建议: export ASCEND_RT_VISIBLE_DEVICES=$(seq -s, 0 $((CARD_NUM>0?CARD_NUM-1:7)))"`,
        verify: 'echo $ASCEND_RT_VISIBLE_DEVICES'
      }
    ]
  },
  {
    id: 'docker-perm',
    title: 'Docker 权限不足',
    severity: 'medium',
    pattern: /(permission denied[^\n]{0,40}docker\.sock|Got permission denied while trying to connect to the Docker daemon|Cannot connect to the Docker daemon)/i,
    reason: '当前用户不在 docker 组，或 docker 服务未启动。',
    checks: ['docker 服务状态', '用户组'],
    fixes: [
      {
        name: '检查服务状态与用户组',
        detail: '先确认服务是否运行，再决定是否加组',
        risk: 'low',
        script: `systemctl is-active docker 2>/dev/null; docker version --format '{{.Server.Version}}' 2>&1 | head -3\necho "---- 当前用户组 ----"\nid -nG`,
        verify: 'systemctl status docker --no-pager -l 2>/dev/null | head -8'
      },
      {
        name: '将当前用户加入 docker 组',
        detail: '需重新登录 shell 生效（newgrp docker 可临时生效）。如无 sudo 权限请联系管理员',
        risk: 'medium',
        script: `sudo usermod -aG docker "$USER" 2>&1 | head -3\n echo "已尝试加入 docker 组，请重新登录或执行 newgrp docker"`,
        verify: 'id -nG | grep -o docker || echo "尚未生效，需重新登录"'
      }
    ]
  },
  {
    id: 'version-mismatch',
    title: '驱动 / 固件 / CANN 版本不配套',
    severity: 'high',
    pattern: /(version[^\n]{0,20}(mismatch|incompatible|not match)|driver[^\n]{0,20}firmware|CANN[^\n]{0,25}(version|mismatch)|EE1001|EE8888)/i,
    reason: '驱动、固件、CANN、torch_npu 之间需按官方“版本配套表”严格对应，跨版本组合易出现算子加载失败或随机报错。',
    checks: ['驱动版本', '固件版本', 'CANN 版本', 'torch_npu 版本'],
    fixes: [
      {
        name: '一次性收集全部版本信息',
        detail: '对照 MindSpeed-LLM / MindIE 文档的版本配套表核验',
        risk: 'low',
        script: `echo "== driver =="; cat /usr/local/Ascend/driver/version.info 2>/dev/null | head -6\necho "== firmware =="; cat /usr/local/Ascend/firmware/version.info 2>/dev/null | head -4\necho "== toolkit =="; cat /usr/local/Ascend/ascend-toolkit/latest/version.cfg 2>/dev/null | head -12\necho "== nnal =="; cat /usr/local/Ascend/nnal/atb/latest/version.cfg 2>/dev/null | head -4\necho "== python =="; python3 -c "import torch,torch_npu;print('torch',torch.__version__);print('torch_npu',torch_npu.__version__)" 2>&1 | head -4`,
        verify: 'npu-smi info | sed -n "1,8p"'
      }
    ]
  },
  {
    id: 'torch-npu-missing',
    title: 'torch_npu 未安装 / 未生效',
    severity: 'medium',
    pattern: /(No module named ['"]?torch_npu|ImportError[^\n]{0,40}torch_npu|torch_npu[^\n]{0,20}(not found|undefined))/i,
    reason: 'torch_npu 需与 torch 版本严格匹配，且依赖 CANN 环境变量。pip 装错版本或未 source set_env.sh 都会导致导入失败。',
    checks: ['torch 版本', 'torch_npu 版本', '环境变量'],
    fixes: [
      {
        name: '核对匹配版本并给出安装建议',
        detail: 'torch_npu 版本号需与 torch 对应（如 torch 2.1.0 → torch_npu 2.1.0.postX）',
        risk: 'low',
        script: `python3 -c "import torch;print('torch:',torch.__version__)" 2>&1\n pip3 show torch_npu 2>/dev/null | head -3\n echo "---- 环境变量是否已加载 ----"\nenv | grep -E "ASCEND_TOOLKIT_HOME|LD_LIBRARY_PATH" | head -4`,
        verify: 'python3 -c "import torch_npu; print(torch_npu.__version__)" 2>&1'
      },
      {
        name: '加载 CANN 环境变量',
        detail: '每个新 shell 都需要 source，建议写入启动脚本而非 /etc/profile 以免版本串台',
        risk: 'low',
        script: `for f in /usr/local/Ascend/ascend-toolkit/set_env.sh /usr/local/Ascend/nnal/atb/set_env.sh; do [ -f "$f" ] && echo "存在: $f" || echo "缺失: $f"; done\n echo "临时加载："\n echo "  source /usr/local/Ascend/ascend-toolkit/set_env.sh"`,
        verify: 'echo $ASCEND_TOOLKIT_HOME'
      }
    ]
  },
  {
    id: 'so-missing',
    title: '动态库缺失（libascend / libhccl 等）',
    severity: 'medium',
    pattern: /(libascend|libhccl|libge_runner|libnnopbase|libamct|libatb)[^\n]{0,20}(not found|cannot open)|error while loading shared libraries/i,
    reason: '动态库搜索路径未包含 CANN 目录，或容器内缺少驱动挂载。',
    checks: ['LD_LIBRARY_PATH', 'ldconfig 缓存', '驱动挂载'],
    fixes: [
      {
        name: '检查库路径与缺失项',
        detail: '用 ldd 定位具体缺失的 so，再决定补路径还是补挂载',
        risk: 'low',
        script: `echo "LD_LIBRARY_PATH=\${LD_LIBRARY_PATH}" | tr ':' '\\n' | head -12\necho "---- CANN 目录 ----"; ls -d /usr/local/Ascend/ascend-toolkit/latest/*/lib64 2>/dev/null | head\necho "---- ldconfig ----"; ldconfig -p 2>/dev/null | grep -E "libhccl|libascend" | head -5`,
        verify: 'ldd $(which python3) 2>/dev/null | grep -i ascend | head'
      },
      {
        name: '临时补齐库路径',
        detail: '不修改系统配置，仅当前会话生效；确认有效后再写入启动脚本',
        risk: 'low',
        script: `export LD_LIBRARY_PATH=/usr/local/Ascend/ascend-toolkit/latest/lib64:/usr/local/Ascend/ascend-toolkit/latest/runtime/lib64:/usr/local/Ascend/driver/lib64:\${LD_LIBRARY_PATH}\necho "已设置，当前值："\necho "$LD_LIBRARY_PATH" | tr ':' '\\n' | head -6`,
        verify: 'echo $LD_LIBRARY_PATH'
      }
    ]
  },
  {
    id: 'op-unsupported',
    title: '算子不支持 / 无可用 kernel',
    severity: 'high',
    pattern: /(Unsupported operator|operator[^\n]{0,30}not support|NotImplementedError[^\n]{0,60}op|no kernel|aclnn[^\n]{0,30}not (found|support)|EZ9999[^\n]{0,60}op)/i,
    reason: '模型中使用了当前 CANN 版本未实现的算子，常见于新模型结构、自定义 CUDA 算子、动态 shape 场景。',
    checks: ['报错算子名', 'CANN 版本', '图模式 / 动态 shape'],
    fixes: [
      {
        name: '定位具体算子并核对支持清单',
        detail: '从日志中提取算子名，对照 CANN 算子清单确认是否支持；若为自定义算子需 Ascend C 重写',
        risk: 'low',
        script: `echo "---- 从最近日志提取算子名 ----"\nfor f in $(ls -t /root/ascend/log/plog/*.log 2>/dev/null | head -3) $(ls -t *.log 2>/dev/null | head -2); do grep -oE "[A-Za-z_][A-Za-z0-9_]{2,}(Op|V[0-9])?" "$f" 2>/dev/null | sort -u | head -15; done\necho "---- CANN 版本 ----"; cat /usr/local/Ascend/ascend-toolkit/latest/version.cfg 2>/dev/null | head -6`,
        verify: 'ls -t /root/ascend/log/plog/*.log 2>/dev/null | head -3'
      },
      {
        name: '兜底：切换执行模式 / 关闭图优化',
        detail: '图模式下不支持的融合可退回单算子执行；动态 shape 场景可尝试固定 shape 或开启动态 shape 缓存',
        risk: 'medium',
        script: `cat <<'EOF'
可尝试的环境变量（写入启动脚本后重启任务）：
  export ASCEND_OPP_DUMP=0
  export ASCEND_LAUNCH_BLOCKING=1        # 同步执行，定位具体算子
  export DYNAMIC_SHAPE_CACHE=1            # 动态 shape 缓存
PyTorch: 在脚本开头加 torch.npu.set_compile_mode(jit_compile=False)
ATC 转换: 加 --op_select_implmode=high_precision 排除精度相关失败
EOF`,
        verify: 'env | grep -E "ASCEND_LAUNCH_BLOCKING|DYNAMIC_SHAPE_CACHE"'
      }
    ]
  },
  {
    id: 'ranktable',
    title: 'ranktable 配置错误',
    severity: 'medium',
    pattern: /(ranktable|RANK_TABLE_FILE|rank[^\n]{0,15}table[^\n]{0,20}(invalid|error|missing))/i,
    reason: '多机训练时 ranktable 的 device_id / ip 与实际不符，或单机场景误用了 ranktable 方式启动。',
    checks: ['启动方式', 'ranktable 内容', 'IP 一致性'],
    fixes: [
      {
        name: '确认启动方式并查看表结构',
        detail: '单机 8 卡优先用 torchrun；多机才需要 ranktable 或 MASTER_ADDR/NODE_RANK 方案',
        risk: 'low',
        script: `echo "---- 当前 rank 相关变量 ----"\nenv | grep -E "RANK|MASTER_ADDR|WORLD_SIZE|NODE_RANK" | sort\necho "---- ranktable ----"\n[ -n "$RANK_TABLE_FILE" ] && { echo "$RANK_TABLE_FILE"; python3 -m json.tool "$RANK_TABLE_FILE" 2>/dev/null | head -40; } || echo "未设置 RANK_TABLE_FILE"`,
        verify: 'hostname -I 2>/dev/null || ip -4 -o addr show | awk \'{print $4}\''
      }
    ]
  },
  {
    id: 'port-in-use',
    title: '端口被占用',
    severity: 'medium',
    pattern: /(Address already in use|bind[^\n]{0,25}(failed|error)[^\n]{0,20}port|EADDRINUSE)/i,
    reason: '服务端口（如 8000/8080/1025）已被其他进程占用，多见于容器未清理或上一个实例未退出。',
    checks: ['端口占用进程', '容器状态'],
    fixes: [
      {
        name: '定位占用进程',
        detail: '先看清是谁占用，再决定换端口还是结束进程（结束进程需人工确认）',
        risk: 'low',
        script: `for p in 8000 8080 1025 8001; do echo "== $p =="; (ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null) | grep ":$p " | head -3; done\necho "---- 运行中的容器 ----"; docker ps --format "{{.Names}}\\t{{.Ports}}\\t{{.Status}}" 2>/dev/null | head -10`,
        verify: 'docker ps --format "{{.Names}}" 2>/dev/null | head'
      },
      {
        name: '改用空闲端口启动',
        detail: '不改动现有进程，直接换端口，最安全',
        risk: 'low',
        script: `PORT=8010\n while (ss -lnt 2>/dev/null | grep -q ":$PORT "); do PORT=$((PORT+1)); done\necho "建议使用空闲端口: $PORT"\n echo "export FAE_PORT=$PORT" > /tmp/fae_port.sh`,
        verify: 'cat /tmp/fae_port.sh'
      }
    ]
  },
  {
    id: 'no-space',
    title: '磁盘空间不足',
    severity: 'high',
    pattern: /(No space left on device|disk[^\n]{0,20}(full|quota exceeded))/i,
    reason: '模型权重、ckpt、容器层或日志占满磁盘；大模型场景单个权重动辄数十 GB。',
    checks: ['磁盘使用率', '大目录', 'docker 占用'],
    fixes: [
      {
        name: '盘点空间占用',
        detail: '只看不删：列出最大目录与 docker 占用，供人工判断',
        risk: 'low',
        script: `df -h | awk 'NR==1 || $5+0>80 {print}'\necho "---- / 下前 10 大目录 ----"\ndu -xh --max-depth=2 / 2>/dev/null | sort -rh | head -10\necho "---- docker 占用 ----"; docker system df 2>/dev/null | head -6`,
        verify: 'df -h | head -5'
      },
      {
        name: '清理可回收空间（需确认）',
        detail: '仅清理已停止容器、悬空镜像与构建缓存，不删除运行中容器与镜像；执行前请确认',
        risk: 'high',
        script: `docker system prune -f 2>&1 | tail -3\n echo "---- 清理后 ----"; df -h | head -5`,
        verify: 'docker ps -a --format "{{.Names}}" | wc -l'
      }
    ]
  },
  {
    id: 'shm-too-small',
    title: '共享内存不足（/dev/shm）',
    severity: 'medium',
    pattern: /(Bus error|shm[^\n]{0,20}(too small|exhausted)|\/dev\/shm[^\n]{0,20}(full|small)|dataloader[^\n]{0,30}worker)/i,
    reason: '容器默认 /dev/shm 仅 64MB，多进程 DataLoader 或推理批处理会撑爆，表现为 Bus error 或进程被 kill。',
    checks: ['容器 shm-size', '/dev/shm 使用率'],
    fixes: [
      {
        name: '查看共享内存大小',
        detail: '确认是否使用了默认 64MB',
        risk: 'low',
        script: `df -h /dev/shm\necho "---- 容器 shm 配置 ----"\ndocker ps --format "{{.Names}}" | while read n; do echo "$n: $(docker inspect $n --format '{{.HostConfig.ShmSize}}' 2>/dev/null)"; done | head -10`,
        verify: 'df -h /dev/shm'
      },
      {
        name: '建议重建容器时加大 shm',
        detail: 'shm-size 无法在线修改，需重建容器；大模型推理建议 100g 以上',
        risk: 'medium',
        script: `cat <<'EOF'
重建容器时加：
  --shm-size=100g
或挂载宿主机目录：
  -v /dev/shm:/dev/shm
EOF`,
        verify: 'docker inspect $(docker ps --format "{{.Names}}" | head -1) --format "{{.HostConfig.ShmSize}}" 2>/dev/null'
      }
    ]
  },
  {
    id: 'segfault',
    title: '进程崩溃（Segmentation fault / core dumped）',
    severity: 'high',
    pattern: /(Segmentation fault|core dumped|SIGSEGV|Aborted \(core dumped\))/i,
    reason: '常见于驱动与 CANN 版本不配套、算子越界、CPU 绑核冲突、host 内存不足或缓存文件损坏。',
    checks: ['版本配套', 'core 文件', 'plog 日志'],
    fixes: [
      {
        name: '收集崩溃现场',
        detail: '保留 core、plog、dmesg，供原厂定位；不清理任何文件',
        risk: 'low',
        script: `echo "---- core 配置 ----"; ulimit -c; cat /proc/sys/kernel/core_pattern\necho "---- 最近 core 文件 ----"; ls -lt /var/core /tmp/core* ./core* 2>/dev/null | head -5\necho "---- dmesg 关键行 ----"; dmesg 2>/dev/null | tail -20 | grep -Ei "davinci|npu|segfault|oom" || echo "(无权限或无匹配)"\necho "---- plog ----"; ls -t /root/ascend/log/plog/*.log 2>/dev/null | head -5`,
        verify: 'ls -lt /root/ascend/log/plog/ 2>/dev/null | head -5'
      },
      {
        name: '清理可能的脏缓存后重试',
        detail: '算子编译缓存损坏会导致启动即崩；清缓存是低风险操作',
        risk: 'medium',
        script: `du -sh ~/.cache/torch_npu ~/atc_data ~/kernel_meta_cache 2>/dev/null\necho "如确认是缓存问题，可执行：rm -rf ~/.cache/torch_npu/* ~/atc_data/* 后重试"`,
        verify: 'du -sh ~/.cache/torch_npu 2>/dev/null'
      }
    ]
  },
  {
    id: 'profiling-fail',
    title: 'Profiling / msprof 采集失败',
    severity: 'medium',
    pattern: /(msprof[^\n]{0,30}(error|fail)|PROFILING[^\n]{0,30}(error|fail)|aclprof[^\n]{0,30}(error|fail)|can not.*profil)/i,
    reason: '采集需要驱动支持与足够权限，同一设备不支持并发采集；输出目录不可写也会直接失败。',
    checks: ['输出目录权限', '是否有其他采集任务', '驱动版本'],
    fixes: [
      {
        name: '检查采集前置条件',
        detail: '确认目录可写、无并发采集、驱动支持 profiling',
        risk: 'low',
        script: `mkdir -p ./fae_prof && touch ./fae_prof/.w && echo "输出目录可写: $(pwd)/fae_prof" && rm -f ./fae_prof/.w\nps -ef | grep -E "msprof|prof" | grep -v grep | head -5\necho "---- 建议采集命令 ----"\necho 'msprof --application="bash start.sh" --output=./fae_prof --ai-core=on --runtime-api=on --task-time=on'`,
        verify: 'ls -ld ./fae_prof'
      }
    ]
  },
  {
    id: 'no-module',
    title: 'Python 依赖缺失',
    severity: 'medium',
    pattern: /(ModuleNotFoundError|No module named ['"][\w.]+['"])/i,
    reason: '容器镜像与业务代码依赖不一致，或 import 了宿主机才有的包。',
    checks: ['缺失模块名', 'pip 列表', '镜像来源'],
    fixes: [
      {
        name: '定位缺失模块并核对环境',
        detail: '列出关键依赖版本，判断是装错镜像还是缺包',
        risk: 'low',
        script: `python3 -V\n pip3 list 2>/dev/null | grep -Ei "torch|transformers|vllm|mindie|numpy|accelerate" | head -12\necho "---- CANN 环境 ----"; echo "\${ASCEND_TOOLKIT_HOME:-未设置}"`,
        verify: 'python3 -c "import sys; print(sys.executable)"'
      }
    ]
  },
  {
    id: 'perm-file',
    title: '文件 / 目录权限不足',
    severity: 'medium',
    pattern: /(Permission denied[^\n]{0,40}(read|open|write|access)|EACCES)/i,
    reason: '权重目录、挂载目录或日志目录属主与容器内用户不一致（容器内多为 root，宿主机文件属主为普通用户）。',
    checks: ['文件属主', '容器运行用户', '挂载方式'],
    fixes: [
      {
        name: '检查属主与挂载权限',
        detail: '只读诊断，不改权限',
        risk: 'low',
        script: `P=\${1:-/home}\nls -ld "$P" 2>/dev/null\n stat -c "%U:%G %a %n" "$P" 2>/dev/null\necho "---- 容器内用户 ----"\ndocker ps --format "{{.Names}}" | head -1 | while read n; do docker exec "$n" id 2>/dev/null; done`,
        verify: 'ls -ld /home'
      },
      {
        name: '授权给容器用户（需确认）',
        detail: '将权重目录授予容器内运行用户，避免 777 全域放开；请替换实际路径后执行',
        risk: 'high',
        script: `echo "示例（请替换路径后手动执行）："\n echo "  sudo chown -R 0:0 /data/models/Qwen3-32B"\n echo "  sudo chmod -R 755 /data/models/Qwen3-32B"`,
        verify: 'stat -c "%U:%G %a" /data/models 2>/dev/null'
      }
    ]
  },
  {
    id: 'mindie-start',
    title: 'MindIE / vLLM-Ascend 服务启动失败',
    severity: 'high',
    pattern: /(MindIE[^\n]{0,40}(fail|error|exit)|mindie[^\n]{0,20}service[^\n]{0,30}(fail|error)|vllm[^\n]{0,30}(error|fail)[^\n]{0,20}(start|launch)|Engine core initialization failed)/i,
    reason: '服务化启动失败常见于权重路径/格式不匹配、端口占用、显存不足、模型配置与引擎不兼容。',
    checks: ['权重路径与格式', '显存', '端口', '引擎日志'],
    fixes: [
      {
        name: '抓取服务启动日志关键错误',
        detail: '从最近日志中提取第一处 ERROR / Traceback，通常就是根因',
        risk: 'low',
        script: `for f in $(ls -t /root/mindie/log/*.log ./logs/*.log /tmp/*.log 2>/dev/null | head -3); do echo "==== $f ===="; grep -nE "ERROR|Traceback|RuntimeError|raise " "$f" 2>/dev/null | head -8; done`,
        verify: 'docker logs --tail 40 $(docker ps -a --format "{{.Names}}" | head -1) 2>&1 | tail -20'
      },
      {
        name: '校验权重目录完整性',
        detail: 'config.json / safetensors 分片 / tokenizer 缺一不可；分片序号缺失会导致加载失败',
        risk: 'low',
        script: `P=\${MODEL_PATH:-/data/models}\necho "目录: $P"; ls -1 "$P" | head -20\necho "---- 关键文件 ----"\nfor f in config.json tokenizer.json tokenizer_config.json generation_config.json; do [ -f "$P/$f" ] && echo "OK  $f" || echo "MISS $f"; done\necho "---- 权重分片 ----"; ls -1 "$P"/*.safetensors 2>/dev/null | wc -l; ls -1 "$P"/*.bin 2>/dev/null | wc -l`,
        verify: 'du -sh /data/models 2>/dev/null'
      }
    ]
  },
  {
    id: 'aicore-error',
    title: 'AI Core 算子执行失败',
    severity: 'high',
    pattern: /(aicore[^\n]{0,40}(error|exception)|Aicore kernel execute failed|507033|EZ9999[^\n]{0,40}execute|kernel launch failed)/i,
    reason: '算子执行期失败，可能由输入越界、精度模式不匹配、确定性计算冲突或硬件降频引起。',
    checks: ['算子名与输入 shape', '精度模式', 'plog'],
    fixes: [
      {
        name: '开启同步执行定位首个失败算子',
        detail: '同步模式下报错位置即真实算子，便于精确定位',
        risk: 'low',
        script: `export ASCEND_LAUNCH_BLOCKING=1\necho "已开启同步执行（仅当前会话，性能会下降）"\necho "复现后从 plog 提取首个 ERROR："\nfor f in $(ls -t /root/ascend/log/plog/*.log 2>/dev/null | head -2); do echo "== $f"; grep -nE "ERROR" "$f" | head -5; done`,
        verify: 'echo $ASCEND_LAUNCH_BLOCKING'
      },
      {
        name: '调整精度模式 / 确定性计算',
        detail: '部分算子在 allow_mix_precision 下越界，可切 high_precision 验证',
        risk: 'medium',
        script: `cat <<'EOF'
尝试以下环境变量（逐个验证）：
  export ASCEND_LAUNCH_BLOCKING=1
  export ALLOW_MIX_PRECISION=0          # 关闭混合精度
  export ASCEND_DETERMINISTIC=1         # 确定性计算
ATC: --precision_mode=high_precision
EOF`,
        verify: 'env | grep -E "MIX_PRECISION|DETERMINISTIC"'
      }
    ]
  },
  {
    id: 'host-mem',
    title: '主机内存不足',
    severity: 'medium',
    pattern: /(Cannot allocate memory|std::bad_alloc|MemoryError|killed.*oom|Out of memory: Killed process)/i,
    reason: '数据加载、权重加载（尤其 safetensors 转格式）与容器内存都会占用 host 内存；大模型加载峰值可达模型体积的 1.5-2 倍。',
    checks: ['host 内存', 'swap', '进程内存'],
    fixes: [
      {
        name: '盘点 host 内存与占用大户',
        detail: '确认是内存真不足还是被其他进程占用',
        risk: 'low',
        script: `free -h\necho "---- 内存 TOP5 ----"\nps -eo pid,ppid,rss,comm --sort=-rss | head -6\necho "---- swap ----"; swapon --show 2>/dev/null | head -3`,
        verify: 'free -g | head -3'
      },
      {
        name: '降低加载峰值',
        detail: '分片加载、限制 DataLoader worker 数，避免峰值叠加',
        risk: 'low',
        script: `cat <<'EOF'
可调项：
  --num-workers 2            # DataLoader 进程数
  --use-low-cpu-mem          # MindSpeed 低内存加载（如有）
  分片加载权重：safetensors 逐片 load 后 del
  关闭不必要的日志缓冲
EOF`,
        verify: 'nproc'
      }
    ]
  }
];

/** 调优建议：根据采集指标给出瓶颈判断与动作 */
function tuneAdvice(m) {
  const out = [];
  const num = (v) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const aicore = num(m.aicoreUtil);      // AI Core 利用率 %
  const hbm = num(m.hbmUtil);            // HBM 带宽利用率 %
  const hccl = num(m.hcclRatio);         // HCCL 通信占比 %
  const host = num(m.hostRatio);         // Host 侧下发占比 %
  const tps = num(m.tps);                // tokens/s
  const ttft = num(m.ttft);              // 首 token 时延 ms

  if (aicore !== null && aicore < 50) out.push({
    level: 'high', title: 'AI Core 利用率偏低（<50%）',
    finding: `AI Core 利用率 ${aicore}%，算力未跑满，多为小算子多、算子未融合或 host 下发阻塞。`,
    actions: [
      '开启图模式 / 算子融合：torch.npu.set_compile_mode(jit_compile=True) 或 ATC 图编译',
      '开启绑核与 CPU 亲和：export CPU_AFFINITY_CONF=1',
      '检查 batch 是否过小，提高 micro-batch 或 max-num-seqs',
      '用 msprof 查看 top 算子是否存在 fragment / 小算子密集下发'
    ],
    script: `export CPU_AFFINITY_CONF=1\nexport ASCEND_LAUNCH_BLOCKING=0\necho "已开启绑核与异步下发，复测后对比 AI Core 利用率"`
  });
  if (hbm !== null && hbm > 80) out.push({
    level: 'high', title: '访存瓶颈（HBM 带宽 >80%）',
    finding: `HBM 带宽利用率 ${hbm}%，属于典型 memory bound，提升算力利用率收益有限。`,
    actions: [
      '启用 KV Cache 量化（--kv-cache-dtype int8/fp8，视版本支持）',
      '权重 W8A8 / W4A16 量化，降低带宽压力',
      '减少冗余 copy，开启 in-place 算子；避免 dtype 反复转换',
      'MoE 场景启用专家并行 EP，降低单卡权重常驻'
    ],
    script: `echo "建议启动参数：--quantization w8a8 --kv-cache-dtype int8 --enable-prefix-caching"`
  });
  if (hccl !== null && hccl > 20) out.push({
    level: 'high', title: '通信瓶颈（HCCL 占比 >20%）',
    finding: `HCCL 通信占比 ${hccl}%，TP/PP 切分过细或 batch 过小导致通信无法掩盖。`,
    actions: [
      '降低 TP、提高单卡负载（如 TP8 → TP4 + DP2）',
      '增大 micro-batch 让计算掩盖通信',
      '启用 HCCL_BUFFSIZE 调大与多流通信',
      '检查是否跨 NUMA / 跨机通信，优先同机内 HCCL'
    ],
    script: `export HCCL_BUFFSIZE=200\nexport HCCL_OP_EXPANSION_MODE=AIV\necho "已调整 HCCL 缓冲与展开模式"`
  });
  if (host !== null && host > 30) out.push({
    level: 'medium', title: 'Host 侧下发占比高（>30%）',
    finding: `Host 侧耗时占比 ${host}%，CPU 成为瓶颈，常见于动态 shape、频繁 sync、Python 层循环。`,
    actions: [
      '开启动态 shape 缓存：export DYNAMIC_SHAPE_CACHE=1',
      '固定输入 shape，减少重编译',
      '去掉逐步 torch.npu.synchronize() 与 .item() 调用',
      '提高 DataLoader worker 与预取，避免等数据'
    ],
    script: `export DYNAMIC_SHAPE_CACHE=1\nexport TASK_QUEUE_ENABLE=2\necho "已开启动态 shape 缓存与任务队列异步"`
  });
  if (ttft !== null && ttft > 1000) out.push({
    level: 'medium', title: '首 token 时延偏高（TTFT > 1s）',
    finding: `TTFT ${ttft}ms，prefill 阶段偏慢，多为长输入 + 大 TP + 未开 prefix cache。`,
    actions: ['启用 prefix caching 复用系统提示词', '开启 chunked prefill 平滑长请求', '适当降低 TP 或使用 PD 分离部署'],
    script: `echo "建议参数：--enable-prefix-caching --enable-chunked-prefill --max-num-batched-tokens 8192"`
  });
  if (tps !== null && tps > 0) out.push({
    level: 'info', title: '基线记录',
    finding: `当前吞吐 ${tps} tokens/s，建议以此为基线，每次只改一项配置做 A/B。`,
    actions: ['固化采集命令与输入长度，保证可比性', '记录 npu-smi 频率、温度，排除降频干扰'],
    script: `npu-smi info -t temp -i 0 2>/dev/null | head -6; npu-smi info -t power -i 0 2>/dev/null | head -6`
  });
  if (!out.length) out.push({
    level: 'info', title: '待补充采集指标',
    finding: '尚未填写关键指标，建议至少采集 AI Core 利用率、HBM 带宽、HCCL 占比、吞吐四项。',
    actions: ['使用 msprof 采集算子级数据', '用 AISBench / vllm-bench 采集吞吐与时延'],
    script: `msprof --application="bash start.sh" --output=./fae_prof --ai-core=on --runtime-api=on --task-time=on`
  });
  return out;
}

function diagnose(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (const rule of RULES) {
    const m = rule.pattern.exec(text);
    if (!m) continue;
    const idx = m.index;
    const upto = text.slice(0, idx);
    const lineNo = upto.split('\n').length;
    const evidence = (lines[lineNo - 1] || m[0]).trim().slice(0, 300);
    hits.push({
      id: rule.id, title: rule.title, severity: rule.severity, reason: rule.reason,
      checks: rule.checks, line: lineNo, evidence, fixes: rule.fixes
    });
  }
  const order = { high: 0, medium: 1, low: 2 };
  return hits.sort((a, b) => (order[a.severity] - order[b.severity]) || (a.line - b.line));
}

module.exports = { diagnose, tuneAdvice, RULES };
