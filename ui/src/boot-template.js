/**
 * Shared Chibi Gemini Starlight Cat-Girl (星穹紫发猫娘) Running Progress Bar Template.
 * Uses 2x Retina transparent WebP stride frames extracted from the user's character sheet.
 */

import {
  CHIBI_RUNNER_FRAME_0,
  CHIBI_RUNNER_FRAME_1,
  CHIBI_RUNNER_HEIGHT,
  CHIBI_RUNNER_WIDTH,
} from "./chibi-runner-assets.js";

export function renderChibiRunnerSpriteHtml() {
  return `
    <div class="chibi-sprite-box" style="width:${CHIBI_RUNNER_WIDTH}px;height:${CHIBI_RUNNER_HEIGHT}px">
      <img class="chibi-sprite-frame f0" src="${CHIBI_RUNNER_FRAME_0}" width="${CHIBI_RUNNER_WIDTH}" height="${CHIBI_RUNNER_HEIGHT}" alt="" draggable="false" />
      <img class="chibi-sprite-frame f1" src="${CHIBI_RUNNER_FRAME_1}" width="${CHIBI_RUNNER_WIDTH}" height="${CHIBI_RUNNER_HEIGHT}" alt="" draggable="false" />
    </div>
  `;
}

export function renderBootStageHtml({
  initialPct = 10,
  subtitle = "星穹猫娘正在飞奔搬运 1,260+ 全中文插件与技能...",
} = {}) {
  const skCards = Array.from({ length: 6 })
    .map(
      () => `
      <div class="skeleton-card">
        <div>
          <div class="sk-line" style="width:58%;height:15px;margin-bottom:10px"></div>
          <div class="sk-line" style="width:94%;margin-bottom:7px"></div>
          <div class="sk-line" style="width:76%"></div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:10px">
          <div class="sk-line" style="width:34%;height:20px"></div>
          <div class="sk-line" style="width:26%;height:26px"></div>
        </div>
      </div>`
    )
    .join("");

  return `
    <div id="boot-stage" class="boot-stage" style="--boot-pct:${initialPct}%">
      <div class="boot-loader-wrap">
        <div class="hachimi-runway">
          <div id="hachimi-runner" class="hachimi-cat-runner">
            <span class="hachimi-dust d1">✦</span>
            <span class="hachimi-dust d2">✧</span>
            <div id="boot-pct-badge" class="hachimi-pct-bubble">✦ ${initialPct}%</div>
            ${renderChibiRunnerSpriteHtml()}
          </div>
          <div class="hachimi-track">
            <div id="boot-progress-fill" class="hachimi-fill"></div>
          </div>
          <div class="hachimi-goal-star" title="终点星门">✦</div>
        </div>

        <div class="boot-loader-title">正在唤醒反重力 GitHub 插件市场...</div>
        <div id="boot-loader-sub" class="boot-loader-sub">${subtitle}</div>
        <div id="boot-retry-zone" style="display:none;margin-top:10px">
          <button type="button" class="btn btn-sm btn-primary" id="boot-retry-btn">🔄 重新连接加载</button>
        </div>
      </div>
      <div class="card-grid" style="opacity:0.62">${skCards}</div>
    </div>
  `;
}
