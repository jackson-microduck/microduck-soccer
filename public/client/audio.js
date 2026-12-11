let ctx
let master
let crowd
const live = []

function context() {
  if (!ctx) ctx = new AudioContext()
  if (ctx.state === 'suspended') ctx.resume()
  return ctx
}

export function soundLevel() {
  try {
    if (localStorage.getItem('md-mute') === '1') return 0
    const n = Number(localStorage.getItem('md-volume'))
    if (Number.isFinite(n)) return Math.max(0, Math.min(1, n))
  } catch { /* local storage can be blocked */ }
  return 1
}

function output() {
  const ac = context()
  if (!master) {
    master = ac.createGain()
    master.connect(ac.destination)
  }
  master.gain.value = soundLevel()
  return master
}

export function setMuted(on) {
  try { localStorage.setItem('md-mute', on ? '1' : '0') } catch { /* ignore */ }
  if (master) master.gain.value = soundLevel()
  if (on) stopMenu()
  else if (musicEnabled()) startMenu()
}

export function setVolume(level) {
  const n = Math.max(0, Math.min(1, Number(level) || 0))
  try { localStorage.setItem('md-volume', String(n)) } catch { /* ignore */ }
  if (localStorage.getItem('md-mute') === '1' && n > 0) {
    try { localStorage.setItem('md-mute', '0') } catch { /* ignore */ }
  }
  if (master) master.gain.value = soundLevel()
}

let noiseBuf
function noiseBuffer() {
  if (!ctx) return null
  if (noiseBuf && noiseBuf.sampleRate === ctx.sampleRate) return noiseBuf
  const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.7), ctx.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1
  noiseBuf = buffer
  return buffer
}

function crowdBurst(seconds, freq, gainValue) {
  if (!ctx || master?.gain.value <= 0) return
  const ac = ctx
  const src = ac.createBufferSource()
  src.buffer = noiseBuffer()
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
  try {
    const ac = context()
    if (ac.state !== 'running') ac.resume()
  } catch { /* autoplay can wait for a tap */ }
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
  const go = () => {
    if (crowd || soundLevel() <= 0) return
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
  gain.gain.value = 0.09
  src.connect(filter)
  filter.connect(gain)
  gain.connect(output())
    src.start()
    crowd = { src, gain, filter }
  }
  if (ac.state === 'suspended') ac.resume().then(go).catch(() => {})
  else go()
}

export function cheerCrowd() {
  if (!crowd || !ctx || master?.gain.value <= 0) return
  if (ctx.state === 'suspended') ctx.resume()
  const now = ctx.currentTime
  const gain = crowd.gain.gain
  gain.cancelScheduledValues(now)
  gain.setValueAtTime(Math.max(0.035, gain.value), now)
  gain.linearRampToValueAtTime(0.28, now + 0.08)
  gain.linearRampToValueAtTime(0.035, now + 2.8)
  const freq = crowd.filter.frequency
  freq.cancelScheduledValues(now)
  freq.setValueAtTime(freq.value, now)
  freq.linearRampToValueAtTime(1100, now + 0.08)
  freq.linearRampToValueAtTime(480, now + 2.8)
  crowdBurst(0.45, 700, 0.22)
  crowdBurst(0.7, 420, 0.16)
  whoop(280, 640, 0.35, 0.09)
  whoop(420, 880, 0.45, 0.07)
  setTimeout(() => whoop(360, 720, 0.3, 0.06), 180)
}

let oohAt = 0
export function oohCrowd() {
  if (!crowd || !ctx || master?.gain.value <= 0) return
  const nowMs = performance.now()
  if (nowMs - oohAt < 800) return
  oohAt = nowMs
  whoop(340, 210, 0.28, 0.08)
  crowdBurst(0.22, 360, 0.12)
  const gain = crowd.gain.gain
  const now = ctx.currentTime
  gain.cancelScheduledValues(now)
  gain.setValueAtTime(Math.max(0.035, gain.value), now)
  gain.linearRampToValueAtTime(0.07, now + 0.05)
  gain.linearRampToValueAtTime(0.035, now + 0.45)
}

let menuTimer
let menuGain
let menuOn = false
const PIANO = [261.63, 293.66, 329.63, 392, 440, 523.25, 587.33, 659.25]

export function musicEnabled() {
  try { return localStorage.getItem('md-music') !== '0' } catch { return true }
}

export function setMusicEnabled(on) {
  try { localStorage.setItem('md-music', on ? '1' : '0') } catch { /* ignore */ }
  if (on) startMenu()
  else stopMenu()
}

function menuBus() {
  const ac = context()
  if (!menuGain) {
    menuGain = ac.createGain()
    menuGain.gain.value = 0.85
    const delay = ac.createDelay()
    delay.delayTime.value = 0.24
    const feedback = ac.createGain()
    feedback.gain.value = 0.2
    const wet = ac.createGain()
    wet.gain.value = 0.3
    menuGain.connect(output())
    menuGain.connect(delay)
    delay.connect(feedback)
    feedback.connect(delay)
    delay.connect(wet)
    wet.connect(output())
  }
  return menuGain
}

function piano(freq) {
  if (!menuOn || !ctx || master?.gain.value <= 0) return
  const ac = ctx
  const t = ac.currentTime
  const bus = menuBus()
  const level = master.gain.value
  for (const [type, mul, peak] of [['triangle', 1, 0.06], ['sine', 2, 0.018]]) {
    const osc = ac.createOscillator()
    const amp = ac.createGain()
    osc.type = type
    osc.frequency.setValueAtTime(freq * mul, t)
    amp.gain.setValueAtTime(0.0001, t)
    amp.gain.exponentialRampToValueAtTime(peak * level, t + 0.03)
    amp.gain.exponentialRampToValueAtTime(0.0001, t + 1.5)
    osc.connect(amp)
    amp.connect(bus)
    osc.start(t)
    osc.stop(t + 1.6)
  }
}

function nextNote() {
  if (!menuOn) return
  piano(PIANO[Math.floor(Math.random() * PIANO.length)])
  if (Math.random() < 0.3) piano(PIANO[Math.floor(Math.random() * 5)])
  menuTimer = setTimeout(nextNote, 1500 + Math.random() * 1700)
}

export function startMenu() {
  if (!musicEnabled() || soundLevel() <= 0 || menuOn) return
  try { context(); if (ctx.state === 'suspended') ctx.resume() } catch { return }
  menuOn = true
  if (menuGain && ctx) {
    const t = ctx.currentTime
    menuGain.gain.cancelScheduledValues(t)
    menuGain.gain.linearRampToValueAtTime(0.85, t + 0.6)
  }
  nextNote()
}

export function stopMenu() {
  menuOn = false
  clearTimeout(menuTimer)
  if (menuGain && ctx) {
    const t = ctx.currentTime
    menuGain.gain.cancelScheduledValues(t)
    menuGain.gain.setValueAtTime(Math.max(0.0001, menuGain.gain.value), t)
    menuGain.gain.linearRampToValueAtTime(0.0001, t + 0.45)
  }
}

export function stopCrowd() {
  if (!crowd) return
  try { crowd.src.stop() } catch { /* already stopped */ }
  try { crowd.gain.disconnect() } catch { /* already gone */ }
  crowd = null
}
