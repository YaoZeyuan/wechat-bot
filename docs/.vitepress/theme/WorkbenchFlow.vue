<template>
  <figure class="flow" aria-label="工作台启动与聊天数据流向">
    <div class="step">
      <span>DSH</span>
      <div><strong>微信工作台插件</strong><small>面板发起启动请求，宿主检查资源并锁定数据目录</small></div>
    </div>
    <div class="edge">创建子进程</div>
    <div class="step">
      <span>Node.js</span>
      <div><strong>本机服务</strong><small>监听回环地址，报告端口，接受宿主健康检查</small></div>
    </div>
    <div class="edge">选择账号并发起查询</div>
    <div class="step">
      <span>只读</span>
      <div><strong>微信本机数据</strong><small>按会话合并消息分库，补全发送者并解析消息</small></div>
    </div>
    <div class="branches">
      <div class="leaf">
        <strong>工作台</strong>
        <small>聊天与朋友圈</small>
      </div>
      <div class="leaf">
        <strong>导出任务</strong>
        <small>文字、网页与名单</small>
      </div>
      <div class="leaf">
        <strong>其他插件</strong>
        <small>MCP 只读查询</small>
      </div>
      <div class="leaf">
        <strong>群机器人</strong>
        <small>按群分发新消息</small>
      </div>
    </div>
    <figcaption>四条路径按需执行，只有群机器人需要启动监听。</figcaption>
  </figure>
</template>

<style scoped>
.flow {
  container-type: inline-size;
  --line: var(--vp-c-brand-2);
  margin: 24px 0;
  padding: clamp(14px, 3vw, 28px);
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-soft);
  line-height: 1.55;
}
.step, .leaf {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  border-radius: 10px;
  padding: 14px;
}
.step {
  display: flex;
  align-items: center;
  gap: 16px;
}
.step span {
  min-width: 66px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-size: 13px;
  font-weight: 600;
  text-align: center;
}
.flow strong { font-size: 15px; }
.flow small, .flow figcaption {
  display: block;
  margin-top: 2px;
  color: var(--vp-c-text-2);
  font-size: 13px;
}
.flow figcaption { text-align: center; margin-top: 16px; }
.edge {
  position: relative;
  padding-left: calc(50% + 12px);
  color: var(--vp-c-text-2);
  font-size: 12px;
  line-height: 40px;
}
.edge::before, .branches::before, .leaf::before {
  content: '';
  position: absolute;
  top: 0;
  left: 50%;
  height: 100%;
  border-left: 1px solid var(--line);
}
.edge::after, .leaf::after {
  content: '';
  position: absolute;
  left: calc(50% - 4.5px);
  bottom: 0;
  border: 5px solid transparent;
  border-top: 6px solid var(--line);
  border-bottom: none;
}
.branches {
  position: relative;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  padding-top: 44px;
  gap: 12px;
}
.branches::before { height: 22px; }
.branches::after {
  content: '';
  position: absolute;
  top: 22px;
  left: calc((100% - 36px) / 8);
  right: calc((100% - 36px) / 8);
  border-top: 1px solid var(--line);
}
.leaf { position: relative; padding: 12px 4px; text-align: center; }
.leaf::before { top: -23px; height: 22px; }
.leaf::after { bottom: calc(100% + 1px); }
@container (max-width: 500px) {
  .step { gap: 10px; padding: 10px; }
  .branches { display: flex; flex-direction: column; padding: 14px 0 0 22px; }
  .branches::before { left: 6px; height: calc(100% - 24px); }
  .branches::after { display: none; }
  .leaf {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 10px;
    min-height: 48px;
  }
  .leaf::before { top: 50%; left: -17px; width: 16px; height: 0; border-top: 1px solid var(--line); }
  .leaf::after { transform: rotate(-90deg); left: -9px; bottom: calc(50% - 3.5px); }
  .leaf small { margin-top: 0; }
}
</style>
