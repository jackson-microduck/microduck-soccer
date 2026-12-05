let ctx
let master
let crowd
const live = []

function context() {
  if (!ctx) ctx = new AudioContext()
  if (ctx.state === 'suspended') ctx.resume()
  return ctx
}

function output() {
  const ac = context()
  if (!master) {
    master = ac.createGain()
    let level = 1
    try {
      if (localStorage.getItem('md-mute') === '1') level = 0
      else {
        const n = Number(localStorage.getItem('md-volume'))
        if (Number.isFinite(n)) level = Math.max(0, Math.min(1, n))
      }
    } catch { /* local storage can be blocked */ }
    master.gain.value = level
    master.connect(ac.destination)
  }
  return master
}

function crowdBurst(seconds, freq, gainValue) {
  if (!ctx || master?.gain.value <= 0) return
  const ac = ctx
  const buffer = ac.createBuffer(1, Math.floor(ac.sampleRate * seconds), ac.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1
  const src = ac.createBufferSource()
  src.buffer = buffer
  const filter = ac.createBiquadFilter()
  filter.type = 'bandpass'
  filter.frequency.value = freq
  filter.Q.value = 0.7
  const amp = ac.createGain()
  const now = ac.currentTime
  amp.gain.setValueAtTime(gainValue * master.gain.value, now)
  amp.gain.exponentialRampToValueAtTime(0.001, now + seconds)
  src.connect(filter)
  filter.connect(amp)
  amp.connect(master)
  src.start(now)
  src.stop(now + seconds + 0.02)
}

function whoop(from, to, dur, gainValue) {
  if (!ctx || master?.gain.value <= 0) return
  const ac = ctx
  const now = ac.currentTime
  const osc = ac.createOscillator()
  const amp = ac.createGain()
  osc.type = 'sawtooth'
  osc.frequency.setValueAtTime(from, now)
  osc.frequency.exponentialRampToValueAtTime(to, now + dur)
  const filter = ac.createBiquadFilter()
  filter.type = 'lowpass'
  filter.frequency.value = 1400
  amp.gain.setValueAtTime(gainValue * master.gain.value, now)
  amp.gain.exponentialRampToValueAtTime(0.001, now + dur)
  osc.connect(filter)
  filter.connect(amp)
  amp.connect(master)
  osc.start(now)
  osc.stop(now + dur + 0.02)
}

export function stopAudio() {
  stopCrowd()
  for (const node of live) {
    try { node.stop() } catch { /* already stopped */ }
  }
  live.length = 0
  if (ctx && ctx.state === 'running') ctx.suspend()
}

function tone(freq, dur, type, gain, slide) {
  const ac = context()
  const t = ac.currentTime
  const osc = ac.createOscillator()
  const amp = ac.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(freq, t)
  if (slide) osc.frequency.exponentialRampToValueAtTime(Math.max(40, slide), t + dur)
  amp.gain.setValueAtTime(gain, t)
  amp.gain.exponentialRampToValueAtTime(0.001, t + dur)
  osc.connect(amp)
  amp.connect(output())
  osc.start(t)
  osc.stop(t + dur + 0.02)
  live.push(osc)
  osc.onended = () => {
    const i = live.indexOf(osc)
    if (i >= 0) live.splice(i, 1)
  }
}

export function unlockAudio() {
  try { context() } catch { /* autoplay can wait for a tap */ }
}

export function playKick() {
  tone(180, 0.12, 'triangle', 0.08, 70)
  oohCrowd()
}

export function playWhistle() {
  tone(880, 0.18, 'sine', 0.05, 990)
  setTimeout(() => tone(990, 0.22, 'sine', 0.05, 880), 180)
}

export function playGoal() {
  tone(523, 0.16, 'triangle', 0.07, 659)
  setTimeout(() => tone(659, 0.16, 'triangle', 0.07, 784), 140)
  setTimeout(() => tone(784, 0.28, 'triangle', 0.07, 1046), 280)
}

export function playQuack() {
  tone(700, 0.08, 'square', 0.03, 320)
  setTimeout(() => tone(520, 0.1, 'square', 0.03, 240), 90)
}

export function playTap() {
  tone(440, 0.05, 'sine', 0.03, 660)
}

export function startCrowd() {
  const ac = context()
  if (crowd) return
  const seconds = 2
  const buffer = ac.createBuffer(1, ac.sampleRate * seconds, ac.sampleRate)
  const data = buffer.getChannelData(0)
  let brown = 0
  for (let i = 0; i < data.length; i++) {
    const white = Math.random() * 2 - 1
    brown = (brown + 0.02 * white) / 1.02
    data[i] = brown * 3.2
  }
  const src = ac.createBufferSource()
  src.buffer = buffer
  src.loop = true
  const filter = ac.createBiquadFilter()
  filter.type = 'bandpass'
  filter.frequency.value = 480
  filter.Q.value = 0.55
  const gain = ac.createGain()
  gain.gain.value = 0.035
  src.connect(filter)
  filter.connect(gain)
  gain.connect(output())
  src.start()
  crowd = { src, gain, filter }
}

export function cheerCrowd() {
  if (!crowd || !ctx || master?.gain.value <= 0) return
  const now = ctx.currentTime
  const gain = crowd.gain.gain
  gain.cancelScheduledValues(now)
  gain.setValueAtTime(Math.max(0.035, gain.value), now)
  gain.linearRampToValueAtTime(0.16, now + 0.08)
  gain.linearRampToValueAtTime(0.035, now + 2.8)
  const freq = crowd.filter.frequency
  freq.cancelScheduledValues(now)
  freq.setValueAtTime(freq.value, now)
  freq.linearRampToValueAtTime(1100, now + 0.08)
  freq.linearRampToValueAtTime(480, now + 2.8)
  crowdBurst(0.45, 700, 0.22)
  crowdBurst(0.7, 420, 0.16)
  whoop(280, 640, 0.35, 0.05)
  whoop(420, 880, 0.45, 0.04)
  setTimeout(() => whoop(360, 720, 0.3, 0.035), 180)
}

let oohAt = 0
export function oohCrowd() {
  if (!crowd || !ctx || master?.gain.value <= 0) return
  const nowMs = performance.now()
  if (nowMs - oohAt < 800) return
  oohAt = nowMs
  whoop(340, 210, 0.28, 0.04)
  crowdBurst(0.22, 360, 0.08)
  const gain = crowd.gain.gain
  const now = ctx.currentTime
  gain.cancelScheduledValues(now)
  gain.setValueAtTime(Math.max(0.035, gain.value), now)
  gain.linearRampToValueAtTime(0.07, now + 0.05)
  gain.linearRampToValueAtTime(0.035, now + 0.45)
}

export function stopCrowd() {
  if (!crowd) return
  try { crowd.src.stop() } catch { /* already stopped */ }
  try { crowd.gain.disconnect() } catch { /* already gone */ }
  crowd = null
}
