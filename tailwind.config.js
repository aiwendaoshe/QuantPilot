/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/renderer/src/**/*.{vue,ts}'],
  theme: {
    extend: {
      colors: {
        bull: '#ef4444', // A股涨 = 红
        bear: '#22c55e', // A股跌 = 绿
        panel: '#11161f',
        panel2: '#1a212e',
        panel3: '#222b3a', // v0.9.37 背景分层第三级
        edge: '#2a3342',
        edgeSoft: '#212936',
        accent: '#f59e0b',
        warn: '#fbbf24', // 提示色（演示数据标记等）
        muted: '#6b7280', // 三级文字
        positive: '#34d399', // 中性「正常/健康」态，与跌绿区分：仅用于状态徽章不用于涨跌
      },
      fontFamily: {
        num: ['JetBrains Mono', 'Cascadia Mono', 'Consolas', 'SF Mono', 'ui-monospace', 'monospace'],
      },
    },
  },
  plugins: [],
};
