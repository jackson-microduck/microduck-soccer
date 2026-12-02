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
    master.gain.value = 1
    master.connect(ac.destination)
  }
  return master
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
  if (!crowd || !ctx) return
  const now = ctx.currentTime
  const gain = crowd.gain.gain
  gain.cancelScheduledValues(now)
  gain.setValueAtTime(Math.max(0.035, gain.value), now)
  gain.linearRampToValueAtTime(0.14, now + 0.08)
  gain.linearRampToValueAtTime(0.035, now + 2.6)
  const freq = crowd.filter.frequency
  freq.cancelScheduledValues(now)
  freq.setValueAtTime(freq.value, now)
  freq.linearRampToValueAtTime(980, now + 0.08)
  freq.linearRampToValueAtTime(480, now + 2.6)
}

export function stopCrowd() {
  if (!crowd) return
  try { crowd.src.stop() } catch { /* already stopped */ }
  try { crowd.gain.disconnect() } catch { /* already gone */ }
  crowd = null
}
