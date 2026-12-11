import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { DRIBBLE, GOAL_H, GOAL_W, integrateMover } from '/shared/game.js'

const SPIN_Q = new THREE.Quaternion()
const BAKE_Q = new THREE.Quaternion()
const AXIS_Z = new THREE.Vector3(0, 0, 1)
const MATS = new Map()

const OMIT = /pcb|bearing|banana|motor_support|speaker|elec_rpi/
const ACCENT = /foot_|ankle_|sole_|bottom_head|jaw|soft_mouth/

let rigPromise

function loadRig() {
  if (!rigPromise) {
    rigPromise = Promise.all([
      new GLTFLoader().loadAsync('/assets/microduck.glb'),
      fetch('/assets/kinematics.json').then((r) => r.json()),
    ]).then(([gltf, kin]) => {
      const geoms = new Map()
      gltf.scene.traverse((obj) => {
        if (obj.isMesh && obj.geometry) {
          obj.geometry.computeVertexNormals()
          geoms.set(obj.name.replace(/\./g, '').toLowerCase(), obj.geometry)
        }
      })
      return { geoms, kin }
    })
  }
  return rigPromise
}

function surface(color, rough, simple) {
  const key = `${simple ? 'L' : 'S'}|${rough}|${color}`
  let mat = MATS.get(key)
  if (mat) return mat
  mat = simple
    ? new THREE.MeshLambertMaterial({ color })
    : new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: 0.06 })
  MATS.set(key, mat)
  return mat
}

function sameLayout(list) {
  const names = Object.keys(list[0].attributes).sort().join(',')
  const indexed = list[0].index != null
  return list.every((geo) => (geo.index != null) === indexed && Object.keys(geo.attributes).sort().join(',') === names)
}

function colorFor(mesh, accent) {
  if (ACCENT.test(mesh)) return accent
  if (/noenoeil/.test(mesh)) return '#ffb000'
  if (/lens|np_f970|power_support/.test(mesh)) return '#14161c'
  if (/xl330|yaw|hip_l|neck|face_part/.test(mesh)) return '#3c404a'
  return '#f6f3ec'
}

function pose(anim, t) {
  const a = {
    left_hip_pitch: 0,
    right_hip_pitch: 0,
    left_knee: 0.12,
    right_knee: 0.12,
    left_ankle: -0.08,
    right_ankle: -0.08,
    left_hip_roll: 0,
    right_hip_roll: 0,
    left_hip_yaw: 0,
    right_hip_yaw: 0,
    neck_pitch: 0.08,
    head_pitch: -0.06,
    head_yaw: 0,
    head_roll: 0,
  }
  const body = { pitch: 0, roll: 0, drop: 0, extraYaw: 0 }
  const s = Math.sin(t * (anim === 'sprint' ? 12 : 8))
  if (anim === 'walk' || anim === 'sprint') {
    const amp = anim === 'sprint' ? 0.7 : 0.48
    a.left_hip_pitch = amp * s
    a.right_hip_pitch = -amp * s
    a.left_knee = 0.15 + Math.max(0, -s) * 0.85
    a.right_knee = 0.15 + Math.max(0, s) * 0.85
    a.left_ankle = -0.12 - a.left_knee * 0.25
    a.right_ankle = -0.12 - a.right_knee * 0.25
    a.neck_pitch = 0.12
    body.roll = s * 0.04
  } else if (anim === 'kick') {
    const u = Math.sin(Math.min(1, t / 0.36) * Math.PI)
    a.right_hip_pitch = -1.45 * u
    a.right_knee = 0.1 + 0.2 * (1 - u)
    a.left_knee = 0.55
    a.left_hip_pitch = 0.35
    a.neck_pitch = -0.2
    body.pitch = -0.18 * u
  } else if (anim === 'slide') {
    body.pitch = 1.35
    body.drop = -0.07
    a.left_knee = 1.15
    a.right_knee = 0.85
    a.left_hip_pitch = -0.7
    a.right_hip_pitch = -0.35
    a.head_pitch = 0.45
  } else if (anim === 'cheer') {
    const hop = Math.abs(Math.sin(t * 8))
    body.drop = hop * 0.07
    a.left_knee = 0.25 + hop * 0.55
    a.right_knee = 0.25 + hop * 0.55
    a.left_hip_pitch = -0.35 * hop
    a.right_hip_pitch = -0.35 * hop
    a.head_pitch = -0.25 - hop * 0.25
    a.neck_pitch = -0.15
    a.head_yaw = Math.sin(t * 8) * 0.2
  } else if (anim === 'dive') {
    body.roll = 1.15
    body.pitch = 0.45
    body.drop = -0.05
    a.left_knee = 0.4
    a.right_knee = 0.5
  } else if (anim === 'fall') {
    const u = Math.min(1, t / 0.28)
    body.pitch = 1.25 * u
    body.drop = -0.06 * u
    a.left_knee = 1.1 * u
    a.right_knee = 1.1 * u
    a.left_hip_pitch = -0.6 * u
    a.right_hip_pitch = -0.6 * u
  } else if (anim === 'getup') {
    const u = Math.max(0, 1 - t / 0.4)
    body.pitch = 1.1 * u
    body.drop = -0.05 * u
    a.left_knee = 0.9 * u + 0.12
    a.right_knee = 0.9 * u + 0.12
  } else if (anim === 'spin') {
    a.head_roll = Math.sin(t * 30) * 0.2
    a.neck_pitch = -0.15
    body.extraYaw = t * 14
  } else if (anim === 'quack') {
    a.head_pitch = 0.15 + Math.abs(Math.sin(t * 16)) * 0.55
    a.head_yaw = Math.sin(t * 8) * 0.35
    a.neck_pitch = -0.15 + Math.sin(t * 8) * 0.15
    body.drop = Math.abs(Math.sin(t * 8)) * -0.02
  } else if (anim === 'bob') {
    a.neck_pitch = Math.sin(t * 7) * 0.45
    a.head_pitch = Math.sin(t * 7 + 0.4) * 0.25
  } else if (anim === 'sit') {
    const k = 0.5 - 0.5 * Math.cos(Math.min(t, 1.2) * 4)
    a.left_knee = 1.25 * k
    a.right_knee = 1.25 * k
    a.left_hip_pitch = -0.85 * k
    a.right_hip_pitch = -0.85 * k
    a.left_ankle = 0.4 * k
    a.right_ankle = 0.4 * k
    body.drop = -0.055 * k
    a.neck_pitch = 0.2 * k
  } else if (anim === 'glide') {
    body.roll = Math.sin(t * 4) * 0.35
    a.left_hip_roll = 0.2
    a.right_hip_roll = -0.2
    a.left_knee = 0.25
    a.right_knee = 0.25
    a.neck_pitch = -0.1
  } else {
    const bob = Math.sin(t * 2.4)
    a.neck_pitch = 0.08 + bob * 0.1
    a.head_yaw = Math.sin(t * 0.9) * 0.16
    a.head_pitch = -0.04 + bob * 0.06
    body.drop = bob * 0.014
    a.left_knee = 0.12 + Math.max(0, bob) * 0.08
    a.right_knee = 0.12 + Math.max(0, -bob) * 0.08
  }
  return { joints: a, body }
}

function buildDuck(geoms, kin, accent, team, name, goalie, simple) {
  const root = new THREE.Group()
  const tilt = new THREE.Group()
  root.add(tilt)
  const native = new THREE.Group()
  native.rotation.x = -Math.PI / 2
  tilt.add(native)
  const groups = new Map()
  const joints = new Map()
  for (const body of kin.bodies) {
    const g = new THREE.Group()
    g.position.set(body.pos[0], body.pos[1], body.pos[2])
    const [w, x, y, z] = body.quat
    g.userData.base = new THREE.Quaternion(x, y, z, w)
    g.quaternion.copy(g.userData.base)
    groups.set(body.name, g)
    if (body.joint) joints.set(body.joint.name, g)
    const buckets = new Map()
    for (const geom of body.geoms || []) {
      if (OMIT.test(geom.mesh)) continue
      const src = geoms.get(geom.mesh.replace(/\./g, '').toLowerCase())
      if (!src) continue
      const mat = surface(colorFor(geom.mesh, accent), 0.58, simple)
      const baked = src.clone()
      const [gw, gx, gy, gz] = geom.quat
      BAKE_Q.set(gx, gy, gz, gw)
      baked.applyQuaternion(BAKE_Q)
      baked.translate(geom.pos[0], geom.pos[1], geom.pos[2])
      const list = buckets.get(mat)
      if (list) list.push(baked)
      else buckets.set(mat, [baked])
    }
    for (const [mat, list] of buckets) {
      if (list.length === 1) {
        g.add(new THREE.Mesh(list[0], mat))
        continue
      }
      const merged = sameLayout(list) ? mergeGeometries(list, false) : null
      if (!merged) {
        for (const one of list) g.add(new THREE.Mesh(one, mat))
      } else {
        g.add(new THREE.Mesh(merged, mat))
      }
    }
  }
  for (const body of kin.bodies) {
    const g = groups.get(body.name)
    if (body.parent && groups.get(body.parent)) groups.get(body.parent).add(g)
    else native.add(g)
  }
  const sash = new THREE.Mesh(
    new THREE.CylinderGeometry(0.042, 0.046, 0.03, 14),
    surface(team === 'A' ? '#ff7a2e' : '#3c92ff', 0.45, simple),
  )
  sash.position.y = 0.145
  tilt.add(sash)
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.16, 20),
    new THREE.MeshBasicMaterial({ color: '#000', transparent: true, opacity: 0.18 }),
  )
  shadow.rotation.x = -Math.PI / 2
  shadow.position.y = 0.012
  root.add(shadow)
  const label = makeLabel(name, team, goalie)
  root.add(label)
  const blades = new THREE.Group()
  const bladeMat = new THREE.MeshBasicMaterial({ color: '#d7e6f5' })
  for (const x of [-0.045, 0.045]) {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.012, 0.09), bladeMat)
    blade.position.set(x, 0.02, 0.02)
    blades.add(blade)
  }
  blades.visible = false
  root.add(blades)
  return {
    root,
    tilt,
    joints,
    blades,
    label,
    labelText: `${goalie ? 'GK ' : ''}${name}`.slice(0, 14),
    apply(anim, time, yaw) {
      const posed = pose(anim, time)
      for (const [name, group] of joints) {
        const angle = posed.joints[name] || 0
        SPIN_Q.setFromAxisAngle(AXIS_Z, angle)
        group.quaternion.copy(group.userData.base).multiply(SPIN_Q)
      }
      tilt.rotation.x = posed.body.pitch
      tilt.rotation.z = posed.body.roll
      tilt.position.y = posed.body.drop
      root.rotation.y = yaw - Math.PI / 2 + posed.body.extraYaw
    },
  }
}

function makeLabel(name, team, goalie) {
  const canvas = document.createElement('canvas')
  canvas.width = 256
  canvas.height = 64
  const g = canvas.getContext('2d')
  g.fillStyle = team === 'A' ? '#ff7a2e' : '#3c92ff'
  roundRect(g, 16, 10, 224, 44, 16)
  g.fill()
  g.fillStyle = '#fff'
  g.font = '700 26px Nunito, Trebuchet MS, sans-serif'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  const text = `${goalie ? 'GK ' : ''}${name}`.slice(0, 14)
  g.fillText(text, 128, 32)
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }))
  sprite.position.y = 0.36
  sprite.scale.set(0.3, 0.075, 1)
  return sprite
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath()
  g.moveTo(x + r, y)
  g.arcTo(x + w, y, x + w, y + h, r)
  g.arcTo(x + w, y + h, x, y + h, r)
  g.arcTo(x, y + h, x, y, r)
  g.arcTo(x, y, x + w, y, r)
  g.closePath()
}

function grassTexture() {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const g = canvas.getContext('2d')
  g.fillStyle = '#3c9a45'
  g.fillRect(0, 0, 128, 128)
  for (let y = 0; y < 8; y++) {
    g.fillStyle = y % 2 ? '#348a3d' : '#46a84f'
    g.fillRect(0, y * 16, 128, 16)
  }
  const tex = new THREE.CanvasTexture(canvas)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

function ballTexture() {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const g = canvas.getContext('2d')
  g.fillStyle = '#f7f7f7'
  g.fillRect(0, 0, 128, 128)
  g.fillStyle = '#1a1a1a'
  for (const [x, y] of [[64, 28], [28, 64], [100, 64], [46, 100], [82, 100]]) {
    g.beginPath()
    g.moveTo(x, y - 12)
    g.lineTo(x + 11, y - 4)
    g.lineTo(x + 7, y + 10)
    g.lineTo(x - 7, y + 10)
    g.lineTo(x - 11, y - 4)
    g.closePath()
    g.fill()
  }
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

function buildField(length, width, goalW, goalH, simple) {
  const group = new THREE.Group()
  const tex = grassTexture()
  tex.repeat.set(width / 0.9, length / 0.9)
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(width, length),
    simple
      ? new THREE.MeshLambertMaterial({ map: tex })
      : new THREE.MeshStandardMaterial({ map: tex, roughness: 0.86 }),
  )
  floor.rotation.x = -Math.PI / 2
  floor.receiveShadow = true
  group.add(floor)
  const lineMat = new THREE.MeshBasicMaterial({ color: '#fffaf3' })
  const line = (w, h, x, z) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), lineMat)
    m.rotation.x = -Math.PI / 2
    m.position.set(x, 0.008, z)
    group.add(m)
  }
  line(width - 0.2, 0.025, 0, 0)
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.48, 40), lineMat)
  ring.rotation.x = -Math.PI / 2
  ring.position.y = 0.008
  group.add(ring)
  const boxD = 0.85
  const boxW = Math.min(width - 0.6, goalW + 0.9)
  for (const sign of [-1, 1]) {
    const z = sign * (length / 2 - boxD / 2 - 0.02)
    line(boxW, 0.025, 0, sign * (length / 2 - boxD))
    line(0.025, boxD, -boxW / 2, z)
    line(0.025, boxD, boxW / 2, z)
  }
  const wallMat = surface('#f7f4ee', 0.9, simple)
  const wallH = 0.72
  const thick = 0.08
  const hl = length / 2
  const hw = width / 2
  const addWall = (w, h, d, x, y, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wallMat)
    m.position.set(x, y, z)
    group.add(m)
  }
  addWall(thick, wallH, length, -hw - thick / 2, wallH / 2, 0)
  addWall(thick, wallH, length, hw + thick / 2, wallH / 2, 0)
  const gap = goalW
  const span = (width + thick * 2 - gap) / 2
  for (const sign of [-1, 1]) {
    const zWall = sign * (hl + thick / 2)
    addWall(span, wallH, thick, -(width / 2) + span / 2, wallH / 2, zWall)
    addWall(span, wallH, thick, width / 2 - span / 2, wallH / 2, zWall)
    const lintel = wallH - goalH
    if (lintel > 0.02) addWall(gap, lintel, thick, 0, goalH + lintel / 2, zWall)
    group.add(buildGoal(sign * hl, goalW, goalH, sign, simple))
  }
  addCrowd(group, length, width)
  return group
}

function addCrowd(group, length, width) {
  const low = phoneScreen()
  const tiers = 3
  const depth = 0.36
  const rise = 0.3
  const gap = low ? 0.4 : 0.26
  const hw = width / 2
  const hl = length / 2
  const concrete = new THREE.MeshLambertMaterial({ color: '#c5cedb' })
  const seat = new THREE.MeshLambertMaterial({ color: '#8ea0b8' })
  const spots = []
  const addDeck = (w, d, x, y, z) => {
    const deck = new THREE.Mesh(new THREE.BoxGeometry(w, 0.08, d), concrete)
    deck.position.set(x, y, z)
    group.add(deck)
    const pad = new THREE.Mesh(new THREE.BoxGeometry(w * 0.92, 0.03, d * 0.78), seat)
    pad.position.set(x, y + 0.05, z)
    group.add(pad)
  }
  const fill = (x0, z0, alongZ, span) => {
    const n = Math.max(2, Math.floor(span / gap))
    for (let s = 0; s < n; s++) {
      const u = (s + 0.5) / n - 0.5
      spots.push({
        x: alongZ ? x0 : x0 + u * span,
        z: alongZ ? z0 + u * span : z0,
        phase: spots.length * 0.47,
      })
    }
  }
  for (const side of [-1, 1]) {
    for (let t = 0; t < tiers; t++) {
      const x = side * (hw + 0.34 + t * depth)
      const y = 0.96 + t * rise
      addDeck(depth * 0.9, length + 0.3, x, y, 0)
      const before = spots.length
      fill(x, 0, true, length * 0.9)
      for (let i = before; i < spots.length; i++) spots[i].y = y + 0.14
    }
  }
  for (const end of [-1, 1]) {
    for (let t = 0; t < tiers; t++) {
      const z = end * (hl + 0.34 + t * depth)
      const y = 0.96 + t * rise
      const flank = Math.max(0.5, (width - 0.95) / 2)
      for (const side of [-1, 1]) {
        const x = side * (flank / 2 + 0.12)
        addDeck(flank, depth * 0.9, x, y, z)
        const before = spots.length
        fill(x, z, false, flank * 0.86)
        for (let i = before; i < spots.length; i++) spots[i].y = y + 0.14
      }
    }
  }
  const count = spots.length
  const body = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.078, low ? 6 : 8, low ? 5 : 6),
    new THREE.MeshLambertMaterial({ color: '#ffffff' }),
    count,
  )
  const head = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.05, low ? 5 : 7, low ? 4 : 5),
    new THREE.MeshLambertMaterial({ color: '#ffffff' }),
    count,
  )
  const color = new THREE.Color()
  const dummy = new THREE.Object3D()
  for (let i = 0; i < count; i++) {
    const spot = spots[i]
    color.setHSL(((i * 47) % 360) / 360, 0.82, 0.54)
    body.setColorAt(i, color)
    color.setHSL(((i * 47) % 360) / 360, 0.7, 0.66)
    head.setColorAt(i, color)
    dummy.position.set(spot.x, spot.y, spot.z)
    dummy.scale.set(1, 1, 1)
    dummy.updateMatrix()
    body.setMatrixAt(i, dummy.matrix)
    dummy.position.y = spot.y + 0.1
    dummy.updateMatrix()
    head.setMatrixAt(i, dummy.matrix)
  }
  if (body.instanceColor) body.instanceColor.needsUpdate = true
  if (head.instanceColor) head.instanceColor.needsUpdate = true
  group.add(body, head)
  group.userData.crowd = { body, head, spots }
}

function buildGoal(z, goalW, goalH, sign, simple) {
  const g = new THREE.Group()
  const white = surface('#f4f7fb', 0.35, simple)
  const post = (x) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.03, goalH, 0.03), white)
    m.position.set(x, goalH / 2, z)
    return m
  }
  g.add(post(-goalW / 2), post(goalW / 2))
  const bar = new THREE.Mesh(new THREE.BoxGeometry(goalW + 0.03, 0.03, 0.03), white)
  bar.position.set(0, goalH, z)
  g.add(bar)
  const depth = 0.34
  const backZ = z + sign * depth
  const solid = surface('#e8eef5', 0.55, simple)
  const back = new THREE.Mesh(new THREE.BoxGeometry(goalW, goalH, 0.03), solid)
  back.position.set(0, goalH / 2, backZ)
  g.add(back)
  for (const x of [-goalW / 2, goalW / 2]) {
    const side = new THREE.Mesh(new THREE.BoxGeometry(0.03, goalH, depth), solid)
    side.position.set(x, goalH / 2, z + sign * depth / 2)
    g.add(side)
  }
  const roof = new THREE.Mesh(new THREE.BoxGeometry(goalW, 0.03, depth), solid)
  roof.position.set(0, goalH, z + sign * depth / 2)
  g.add(roof)
  return g
}

export function graphicsIsLow() {
  return false
}

function phoneScreen() {
  return matchMedia('(pointer: coarse)').matches && Math.min(window.innerWidth || 1200, window.innerHeight || 800) < 900
}

function pixelCap() {
  const dpr = window.devicePixelRatio || 1
  return Math.min(dpr, phoneScreen() ? 1.5 : 2)
}

function makeRenderer(canvas, low) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: !low,
    alpha: true,
    powerPreference: low ? 'low-power' : 'high-performance',
  })
  renderer.setPixelRatio(1)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.shadowMap.enabled = false
  return renderer
}

function retint(root, low) {
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material || obj.material.isMeshBasicMaterial) return
    const prev = obj.material
    if (low && prev.isMeshLambertMaterial) return
    if (!low && prev.isMeshStandardMaterial) return
    obj.material = low
      ? new THREE.MeshLambertMaterial({
        color: prev.color.clone(),
        map: prev.map,
        transparent: prev.transparent,
        opacity: prev.opacity,
        side: prev.side,
      })
      : new THREE.MeshStandardMaterial({
        color: prev.color.clone(),
        map: prev.map,
        roughness: 0.46,
        metalness: 0.06,
        transparent: prev.transparent,
        opacity: prev.opacity,
        side: prev.side,
      })
  })
}

const SKIES = {
  '1v1': { top: '#7ec8ff', horizon: '#e7f6ff', fog: '#d7ecff', hemi: '#fff8ee', ground: '#c9a27a', sun: '#fffaf2', sunI: 1.45 },
  '2v2': { top: '#ff7a3a', horizon: '#ffd7a8', fog: '#ffc49a', hemi: '#ffe0c2', ground: '#c4784a', sun: '#ffb060', sunI: 1.15 },
  '3v3': { top: '#070d22', horizon: '#243056', fog: '#1a2444', hemi: '#8aa0d0', ground: '#141018', sun: '#9bb4ff', sunI: 0.45, stars: true },
  '4v4': { top: '#4a2d78', horizon: '#f0a0c8', fog: '#c48ab0', hemi: '#f0c8e0', ground: '#6a4030', sun: '#ffd0e8', sunI: 0.85 },
  '5v5': { top: '#3ec0ff', horizon: '#fff4c4', fog: '#d8f2ff', hemi: '#fffef4', ground: '#d8c090', sun: '#fff6c8', sunI: 1.65 },
}

function skyGradient(top, horizon) {
  const canvas = document.createElement('canvas')
  canvas.width = 4
  canvas.height = 128
  const g = canvas.getContext('2d')
  const grad = g.createLinearGradient(0, 0, 0, 128)
  grad.addColorStop(0, top)
  grad.addColorStop(0.58, horizon)
  grad.addColorStop(1, horizon)
  g.fillStyle = grad
  g.fillRect(0, 0, 4, 128)
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

function crestTexture(src, name, color) {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const g = canvas.getContext('2d')
  const letters = String(name || 'Club').trim().split(/\s+/).map((word) => word[0] || '').join('').slice(0, 3).toUpperCase() || 'C'
  const paint = () => {
    g.clearRect(0, 0, 128, 128)
    g.fillStyle = color
    g.beginPath()
    g.arc(64, 64, 56, 0, Math.PI * 2)
    g.fill()
    g.fillStyle = '#fff'
    g.font = '700 46px sans-serif'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(letters, 64, 68)
  }
  paint()
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  if (src && typeof src === 'string') {
    const img = new Image()
    img.onload = () => {
      g.clearRect(0, 0, 128, 128)
      g.save()
      g.beginPath()
      g.arc(64, 64, 56, 0, Math.PI * 2)
      g.clip()
      g.drawImage(img, 10, 10, 108, 108)
      g.restore()
      tex.needsUpdate = true
    }
    img.src = src
  }
  return tex
}

function addCrest(group, src, name, color, x, z) {
  const mesh = new THREE.Mesh(
    new THREE.CircleGeometry(0.38, 24),
    new THREE.MeshBasicMaterial({ map: crestTexture(src, name, color), transparent: true, opacity: 0.62, depthWrite: false }),
  )
  mesh.rotation.x = -Math.PI / 2
  mesh.position.set(x, 0.021, z)
  group.add(mesh)
}

export async function createWorld(canvas) {
  let simple = graphicsIsLow()
  let renderer = makeRenderer(canvas, simple)
  const scene = new THREE.Scene()
  scene.background = new THREE.Color('#d7ecff')
  scene.fog = new THREE.Fog('#d7ecff', 14, 36)
  const camera = new THREE.PerspectiveCamera(52, 1, 0.05, 40)
  const hemi = new THREE.HemisphereLight('#fff8ee', '#c9a27a', 1.25)
  scene.add(hemi)
  const sun = new THREE.DirectionalLight('#fffaf2', 1.45)
  sun.position.set(4, 8, 3)
  if (!phoneScreen()) {
    sun.castShadow = true
    sun.shadow.mapSize.set(512, 512)
    sun.shadow.camera.near = 0.4
    sun.shadow.camera.far = 24
    sun.shadow.camera.left = -8
    sun.shadow.camera.right = 8
    sun.shadow.camera.top = 8
    sun.shadow.camera.bottom = -8
    renderer.shadowMap.enabled = true
  }
  scene.add(sun)
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(28, 16, 10),
    new THREE.MeshBasicMaterial({ side: THREE.BackSide, depthWrite: false }),
  )
  scene.add(sky)
  const starPos = new Float32Array(70 * 3)
  for (let i = 0; i < 70; i++) {
    const th = (i * 2.4) % (Math.PI * 2)
    const ph = (i % 9) / 9
    starPos[i * 3] = Math.cos(th) * (10 + ph * 12)
    starPos[i * 3 + 1] = 7 + ph * 14
    starPos[i * 3 + 2] = Math.sin(th) * (10 + ph * 12)
  }
  const stars = new THREE.Points(
    new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(starPos, 3)),
    new THREE.PointsMaterial({ color: '#fff8e8', size: 0.14, sizeAttenuation: true }),
  )
  stars.visible = false
  scene.add(stars)
  let skyMode = ''
  function applySky(mode) {
    const id = SKIES[mode] ? mode : '1v1'
    if (skyMode === id) return
    skyMode = id
    const mood = SKIES[id]
    scene.fog.color.set(mood.fog)
    scene.background = new THREE.Color(mood.fog)
    hemi.color.set(mood.hemi)
    hemi.groundColor.set(mood.ground)
    sun.color.set(mood.sun)
    sun.intensity = mood.sunI
    if (sky.material.map) sky.material.map.dispose()
    sky.material.map = skyGradient(mood.top, mood.horizon)
    sky.material.needsUpdate = true
    stars.visible = !!mood.stars
  }
  const { geoms, kin } = await loadRig()
  let field = null
  let fieldKey = ''
  const ducks = new Map()
  const ball = new THREE.Mesh(
    new THREE.SphereGeometry(0.078, simple ? 12 : 20, simple ? 10 : 14),
    new THREE.MeshStandardMaterial({ map: ballTexture(), roughness: 0.32, emissive: '#ffb000', emissiveIntensity: 0.45 }),
  )
  if (!phoneScreen()) ball.castShadow = true
  scene.add(ball)
  const ballRing = new THREE.Mesh(
    new THREE.RingGeometry(0.11, 0.16, 24),
    new THREE.MeshBasicMaterial({ color: '#ffe14a', side: THREE.DoubleSide }),
  )
  ballRing.rotation.x = -Math.PI / 2
  scene.add(ballRing)
  const ballPip = new THREE.Mesh(
    new THREE.SphereGeometry(0.032, 8, 6),
    new THREE.MeshBasicMaterial({ color: '#ffe14a' }),
  )
  scene.add(ballPip)
  const ballShadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.09, 16),
    new THREE.MeshBasicMaterial({ color: '#000', transparent: true, opacity: 0.16 }),
  )
  ballShadow.rotation.x = -Math.PI / 2
  scene.add(ballShadow)
  const sparks = []
  const sparkGeo = new THREE.SphereGeometry(0.03, 8, 8)
  let mode = 'demo'
  let replay = null
  let watchSnap = null
  let crowdFrame = 0
  let demoStamp = 0
  const fanDummy = new THREE.Object3D()
  let snap = null
  let meId = null
  let orbit = 0
  let camYaw = 0
  let aimHold = 0
  let lookDrag = false
  let lookBehind = false
  let firstPerson = false
  let spinYaw = null
  let driveFollow = () => false
  let namer = (_id, name) => name
  const trails = new Map()
  const history = new Map()
  function remember(id, x, z, yaw, t) {
    const buf = history.get(id) || []
    let i = buf.length
    while (i > 0 && buf[i - 1].t > t) i -= 1
    if (i < buf.length && Math.abs(buf[i].t - t) < 12) return
    buf.splice(i, 0, { t, x, z, yaw })
    if (buf.length > 10) buf.shift()
    history.set(id, buf)
  }
  function poseAt(id, time) {
    const buf = history.get(id)
    if (!buf?.length) return null
    const last = buf[buf.length - 1]
    const prev = buf.length > 1 ? buf[buf.length - 2] : null
    const mix = (a, b, u) => {
      let dy = ((b.yaw - a.yaw + Math.PI) % (Math.PI * 2)) - Math.PI
      if (dy < -Math.PI) dy += Math.PI * 2
      return { x: a.x + (b.x - a.x) * u, z: a.z + (b.z - a.z) * u, yaw: a.yaw + dy * u }
    }
    if (prev && Math.hypot(last.x - prev.x, last.z - prev.z) > 1.2 && time - prev.t < 450) {
      return mix(prev, last, Math.min(1, Math.max(0, (time - prev.t) / 450)))
    }
    if (time <= buf[0].t) return buf[0]
    if (time >= last.t) return last
    let i = 1
    while (i < buf.length && buf[i].t < time) i += 1
    const a = buf[i - 1]
    const b = buf[i]
    const jump = Math.hypot(b.x - a.x, b.z - a.z)
    const u = jump > 1.2 ? Math.min(1, (time - a.t) / 450) : (time - a.t) / Math.max(1, b.t - a.t)
    return mix(a, b, u)
  }
  let ballTrail = null
  let dragging = false
  let lastX = 0
  let demoT = 0
  const shown = new Map()
  let ballShown = { x: 0.35, y: 0.078, z: 0.2 }
  let pred = null
  let inputSource = null
  let aimYaw = 0
  let running = true
  let last = performance.now()

  function resize() {
    const w = canvas.clientWidth || 1
    const h = canvas.clientHeight || 1
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    const coarse = matchMedia('(pointer: coarse)').matches
    camera.fov = coarse && w > h ? 64 : 52
    camera.updateProjectionMatrix()
  }

  function crosshairPoint() {
    camera.updateMatrixWorld()
    const dir = new THREE.Vector3()
    camera.getWorldDirection(dir)
    const origin = camera.position
    const planeY = 0.09
    if (dir.y < -0.02) {
      const t = (planeY - origin.y) / dir.y
      if (t > 0.15 && t < 28) {
        return { x: origin.x + dir.x * t, z: origin.z + dir.z * t }
      }
    }
    const flat = Math.hypot(dir.x, dir.z) || 1
    return { x: origin.x + (dir.x / flat) * 8, z: origin.z + (dir.z / flat) * 8 }
  }

  function ensureField(spec) {
    applySky(spec.mode)
    const key = `${spec.length}:${spec.width}:${spec.goalW}:${spec.goalH}:${spec.mode || ''}:${spec.clubMatch ? 1 : 0}:${(spec.homeName || '').slice(0, 24)}:${(spec.awayName || '').slice(0, 24)}`
    if (key === fieldKey) return
    if (field) scene.remove(field)
    field = buildField(spec.length, spec.width, spec.goalW, spec.goalH, simple)
    if (spec.clubMatch) {
      const hl = spec.length / 2
      addCrest(field, spec.homeLogo, spec.homeName, '#ff7a2e', 0, -hl + 1.35)
      addCrest(field, spec.awayLogo, spec.awayName, '#3c92ff', 0, hl - 1.35)
    }
    scene.add(field)
    fieldKey = key
  }

  function ensureDuck(p) {
    let duck = ducks.get(p.id)
    if (!duck) {
      duck = buildDuck(geoms, kin, p.color || '#ff6a1a', p.team || 'A', p.name || 'Duck', !!p.goalie, simple)
      ducks.set(p.id, duck)
      if (!phoneScreen()) duck.root.traverse((obj) => { if (obj.isMesh) obj.castShadow = true })
      scene.add(duck.root)
      shown.set(p.id, { x: p.x, z: p.z, yaw: p.yaw })
    }
    return duck
  }

  function damp(a, b, lambda, dt) {
    return a + (b - a) * (1 - Math.exp(-lambda * dt))
  }

  function dampAngle(a, b, lambda, dt) {
    let d = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI
    if (d < -Math.PI) d += Math.PI * 2
    return a + d * (1 - Math.exp(-lambda * dt))
  }

  function animateCrowd(excited) {
    const crowd = field?.userData?.crowd
    if (!crowd) return
    const amp = excited ? 0.085 : 0.028
    const speed = excited ? 10 : 3.2
    for (let i = 0; i < crowd.spots.length; i++) {
      const spot = crowd.spots[i]
      const hop = Math.abs(Math.sin(demoT * speed + spot.phase)) * amp
      const base = spot.y || 0.1
      fanDummy.position.set(spot.x, base + hop, spot.z)
      fanDummy.scale.set(1, 1 + hop * 2, 1)
      fanDummy.rotation.set(0, 0, 0)
      fanDummy.updateMatrix()
      crowd.body.setMatrixAt(i, fanDummy.matrix)
      fanDummy.position.y = base + 0.08 + hop
      fanDummy.scale.set(1, 1, 1)
      fanDummy.updateMatrix()
      crowd.head.setMatrixAt(i, fanDummy.matrix)
    }
    crowd.body.instanceMatrix.needsUpdate = true
    crowd.head.instanceMatrix.needsUpdate = true
  }

  const fly = { on: false, yaw: 0, pitch: -0.25, f: 0, s: 0, u: 0, fast: false }
  function stepFly(dt) {
    const speed = (fly.fast ? 6.5 : 2.6) * dt
    const cp = Math.cos(fly.pitch)
    const fx = Math.sin(fly.yaw) * cp
    const fy = Math.sin(fly.pitch)
    const fz = Math.cos(fly.yaw) * cp
    const rx = Math.cos(fly.yaw)
    const rz = -Math.sin(fly.yaw)
    camera.position.x += (fx * fly.f + rx * fly.s) * speed
    camera.position.y += (fy * fly.f + fly.u) * speed
    camera.position.z += (fz * fly.f + rz * fly.s) * speed
    camera.lookAt(camera.position.x + fx, camera.position.y + fy, camera.position.z + fz)
  }

  function drawWatch(dt) {
    const snapNow = watchSnap
    if (!snapNow) return
    ensureField({
      ...(snapNow.field || { length: 7, width: 4.2, goalW: GOAL_W, goalH: GOAL_H }),
      mode: snapNow.mode,
    })
    const ids = new Set()
    for (const p of snapNow.players || []) {
      const id = String(p.id)
      ids.add(id)
      const duck = ensureDuck(p)
      duck.root.position.set(p.x || 0, 0, p.z || 0)
      duck.apply(p.anim || 'idle', demoT, p.yaw || 0)
    }
    for (const [id, duck] of ducks) {
      if (id === 'demo' || ids.has(id)) continue
      scene.remove(duck.root)
      ducks.delete(id)
    }
    const ballPos = snapNow.ball || { x: 0, y: 0.078, z: 0 }
    ball.position.set(ballPos.x || 0, Math.max(0.078, ballPos.y || 0.078), ballPos.z || 0)
    ballShadow.position.set(ball.position.x, 0.01, ball.position.z)
    if (fly.on) stepFly(dt)
  }

  function drawReplay(dt) {
    const frames = replay.frames || []
    if (!frames.length) return
    if (replay.playing) replay.time += dt
    const end = frames[frames.length - 1].t || 0
    if (replay.time >= end) {
      replay.time = end
      replay.playing = false
    }
    let i = 0
    while (i < frames.length - 1 && frames[i + 1].t <= replay.time) i += 1
    const a = frames[i]
    const b = frames[Math.min(frames.length - 1, i + 1)]
    const span = Math.max(0.001, (b.t || 0) - (a.t || 0))
    const u = a === b ? 0 : Math.min(1, Math.max(0, (replay.time - (a.t || 0)) / span))
    const mix = (left, right, index) => (left[index] || 0) + ((right[index] || 0) - (left[index] || 0)) * u
    const spec = replay.field || { length: 7, width: 4.2, goalW: GOAL_W, goalH: GOAL_H }
    ensureField(spec)
    const ids = new Set()
    for (let n = 0; n < (a.p || []).length; n++) {
      const pa = a.p[n]
      const pb = (b.p || []).find((row) => row[0] === pa[0]) || pa
      const id = String(pa[0])
      ids.add(id)
      const team = pa[5] || (n % 2 ? 'B' : 'A')
      const duck = ensureDuck({
        id,
        name: 'Duck',
        team,
        color: pa[6] || (team === 'B' ? '#3c92ff' : '#ff7a2e'),
        x: pa[1],
        z: pa[2],
        yaw: pa[3] || 0,
      })
      duck.root.position.set(mix(pa, pb, 1), 0, mix(pa, pb, 2))
      duck.apply(pa[4] || 'idle', demoT, pa[3] || 0)
    }
    for (const [id, duck] of ducks) {
      if (ids.has(id)) continue
      scene.remove(duck.root)
      ducks.delete(id)
    }
    const bb = b.b || a.b || [0, 0, 0.078]
    const ba = a.b || [0, 0, 0.078]
    const bx = mix(ba, bb, 0)
    const bz = mix(ba, bb, 1)
    const by = ba.length > 2 ? mix(ba, bb, 2) : 0.078
    ball.position.set(bx, Math.max(0.078, by), bz)
    ballShadow.position.set(bx, 0.01, bz)
    if (!fly.on) {
      camera.position.set(bx * 0.2, 2.4, bz - 3.6)
      camera.lookAt(bx, 0.12, bz)
    } else stepFly(dt)
    if (a.s && b.s && (a.s[0] !== b.s[0] || a.s[1] !== b.s[1])) replay.cheer = demoT + 1.6
  }

  function frame(now) {
    if (!running) return
    const dt = Math.min(0.05, (now - last) / 1000)
    last = now
    demoT += dt
    if (mode === 'replay' && replay) {
      drawReplay(dt)
    } else if (mode === 'watch' && watchSnap) {
      drawWatch(dt)
    } else if (mode === 'demo') {
      const box = canvas.getBoundingClientRect()
      if (document.hidden || box.width < 40 || box.height < 40 || now - demoStamp < 50) {
        requestAnimationFrame(frame)
        return
      }
      demoStamp = now
      ensureField({ length: 7, width: 4.2, goalW: GOAL_W, goalH: GOAL_H, mode: '1v1' })
      const duck = ensureDuck({ id: 'demo', name: 'Microduck', team: 'A', color: '#ff6a1a', x: 0, z: 0, yaw: 0 })
      const anims = ['idle', 'walk', 'kick', 'spin', 'quack', 'bob', 'sit', 'glide']
      const anim = anims[Math.floor(demoT / 2.2) % anims.length]
      const yaw = demoT * 0.25
      duck.apply(anim, demoT, yaw)
      duck.root.position.set(0, 0, 0)
      ball.position.set(Math.sin(demoT) * 0.35, 0.078 + Math.abs(Math.sin(demoT * 2)) * 0.05, 0.45)
      ballShadow.position.set(ball.position.x, 0.01, ball.position.z)
      const dist = 1.05
      camera.position.set(Math.sin(yaw) * -dist, 0.62, Math.cos(yaw) * -dist)
      camera.lookAt(0.05, 0.14, 0.12)
    } else if (snap) {
      ensureField({
        ...snap.field,
        mode: snap.mode,
        clubMatch: !!snap.clubMatch,
        homeLogo: snap.homeLogo,
        awayLogo: snap.awayLogo,
        homeName: snap.homeName,
        awayName: snap.awayName,
      })
      const ids = new Set(snap.players.map((p) => p.id))
      for (const [id, duck] of ducks) {
        if (!ids.has(id)) {
          scene.remove(duck.root)
          ducks.delete(id)
          shown.delete(id)
          trails.delete(id)
        }
      }
      const me = snap.players.find((p) => p.id === meId)
      if (me && pred) {
        if (inputSource && snap.phase === 'play') {
          const stick = inputSource()
          pred.cmd.mx = stick.mx
          pred.cmd.mz = stick.mz
          pred.cmd.sprint = !!stick.sprint
          if (Number.isFinite(stick.sens)) pred.cmd.sens = stick.sens
          pred.wait = me.wait || 0
          if (stick.spinHold && snap.ball.owner !== meId && !(me.wait > 0)) pred.yaw += dt * 7
        }
        pred.team = me.team
        if (snap.phase === 'countdown' || snap.phase === 'fulltime') {
          pred.x = me.x
          pred.z = me.z
          pred.yaw = me.yaw
          pred.vx = 0
          pred.vz = 0
          pred.cmd.mx = 0
          pred.cmd.mz = 0
        } else if (['idle', 'walk', 'sprint'].includes(me.anim) && snap.phase === 'play') {
          integrateMover(pred, dt, { phase: 'play', celebrateTeam: null, ball: { owner: snap.ball.owner } })
        } else {
          pred.x = me.x
          pred.z = me.z
          pred.yaw = me.yaw
          pred.vx = 0
          pred.vz = 0
        }
      }
      for (const p of snap.players) {
        const duck = ensureDuck(p)
        const label = `${p.goalie ? 'GK ' : ''}${namer(p.id, p.name || 'Duck')}`.slice(0, 14)
        if (duck.labelText !== label) {
          if (duck.label) duck.root.remove(duck.label)
          duck.label = makeLabel(namer(p.id, p.name || 'Duck'), p.team || 'A', !!p.goalie)
          duck.labelText = label
          duck.root.add(duck.label)
        }
        const view = shown.get(p.id)
        const mine = p.id === meId
        const usePred = mine && pred && !me.stun && snap.phase === 'play' && ['idle', 'walk', 'sprint'].includes(p.anim)
        if (usePred) {
          const gap = Math.hypot(pred.x - me.x, pred.z - me.z)
          if (gap > 0.45) {
            const k = gap > 1.8 ? 2.4 : 3.6
            pred.x = damp(pred.x, me.x, k, dt)
            pred.z = damp(pred.z, me.z, k, dt)
            pred.yaw = dampAngle(pred.yaw, me.yaw, 4, dt)
          }
          view.x = pred.x
          view.z = pred.z
          view.yaw = pred.yaw
        } else if (mine && (p.anim === 'slide' || p.anim === 'fall' || p.anim === 'getup')) {
          view.x = p.x
          view.z = p.z
          view.yaw = p.yaw
        } else if (mine) {
          view.x = damp(view.x, p.x, 8, dt)
          view.z = damp(view.z, p.z, 8, dt)
          view.yaw = dampAngle(view.yaw, p.yaw, 8, dt)
        } else if (snap.phase === 'countdown' || snap.phase === 'fulltime') {
          view.x = p.x
          view.z = p.z
          view.yaw = p.yaw
        } else {
          const posed = poseAt(p.id, now - 60)
          if (posed && document.visibilityState !== 'hidden') {
            view.x = posed.x
            view.z = posed.z
            view.yaw = posed.yaw
            if (mine && snap.ball?.owner === meId) view.yaw = aimYaw
            duck.root.position.set(view.x, 0, view.z)
            duck.apply(p.anim || 'idle', p.animT || demoT, view.yaw)
            if (duck.blades) duck.blades.visible = p.anim === 'spin' && snap.ball.owner !== p.id
            continue
          }
          const tr = trails.get(p.id)
          if (tr && tr.bt > tr.at) {
            const u = Math.min(1, Math.max(0, (now - 50 - tr.at) / (tr.bt - tr.at)))
            view.x = tr.ax + (tr.bx - tr.ax) * u
            view.z = tr.az + (tr.bz - tr.az) * u
            view.yaw = dampAngle(tr.ay, tr.by, 8, u)
          } else {
            view.x = damp(view.x, p.x, 18, dt)
            view.z = damp(view.z, p.z, 18, dt)
            view.yaw = dampAngle(view.yaw, p.yaw, 16, dt)
          }
        }
        if (mine && snap.ball?.owner === meId) view.yaw = aimYaw
        duck.root.position.set(view.x, 0, view.z)
        duck.apply(p.anim || 'idle', p.animT || demoT, view.yaw)
        if (duck.blades) duck.blades.visible = p.anim === 'spin' && snap.ball.owner !== p.id
      }
      let bx = snap.ball.x
      let by = snap.ball.y
      let bz = snap.ball.z
      const ownBall = me && snap.ball.owner === meId && pred
      if (ownBall) {
        const hold = aimYaw
        bx = pred.x + Math.sin(hold) * DRIBBLE
        bz = pred.z + Math.cos(hold) * DRIBBLE
        by = 0.078
        ballShown.x = bx
        ballShown.y = by
        ballShown.z = bz
      } else if ((snap.phase === 'countdown' || snap.phase === 'fulltime') || !ballTrail) {
        ballShown.x = bx
        ballShown.y = by
        ballShown.z = bz
      } else if (ballTrail.bt > ballTrail.at) {
        const u = Math.min(1, Math.max(0, (now - 50 - ballTrail.at) / (ballTrail.bt - ballTrail.at)))
        ballShown.x = ballTrail.ax + (ballTrail.bx - ballTrail.ax) * u
        ballShown.y = ballTrail.ay + (ballTrail.by - ballTrail.ay) * u
        ballShown.z = ballTrail.az + (ballTrail.bz - ballTrail.az) * u
      } else {
        ballShown.x = damp(ballShown.x, bx, 22, dt)
        ballShown.y = damp(ballShown.y, by, 22, dt)
        ballShown.z = damp(ballShown.z, bz, 22, dt)
      }
      ball.position.set(ballShown.x, Math.max(0.078, ballShown.y), ballShown.z)
      ballShadow.position.set(ball.position.x, 0.01, ball.position.z)
      const follow = me ? shown.get(me.id) : null
      const face = follow ? follow.yaw : camYaw
      const spinning = me && me.anim === 'spin'
      if (spinning) {
        if (spinYaw == null) spinYaw = camYaw
        camYaw = spinYaw
      } else {
        spinYaw = null
        const driving = driveFollow()
        if (!lookDrag && driving && performance.now() - aimHold > 1600) camYaw = dampAngle(camYaw, face, 4, dt)
      }
      const yaw = lookBehind ? camYaw + Math.PI : camYaw
      aimYaw = yaw
      const dist = firstPerson ? 0.02 : 1.35
      const eye = firstPerson ? 0.34 : 0.78
      const focus = follow || { x: snap.ball.x, z: snap.ball.z }
      camera.position.set(focus.x - Math.sin(yaw) * dist, eye, focus.z - Math.cos(yaw) * dist)
      camera.lookAt(focus.x + Math.sin(yaw) * 1.2, firstPerson ? 0.3 : 0.14, focus.z + Math.cos(yaw) * 1.2)
      if (snap.field) {
        const hw = snap.field.width / 2 + 1.2
        const hl = snap.field.length / 2 + 1.2
        camera.position.x = Math.max(-hw, Math.min(hw, camera.position.x))
        camera.position.z = Math.max(-hl, Math.min(hl, camera.position.z))
        camera.position.y = Math.max(0.22, Math.min(1.25, camera.position.y))
        camera.lookAt(focus.x + Math.sin(yaw) * 1.2, firstPerson ? 0.3 : 0.14, focus.z + Math.cos(yaw) * 1.2)
      }
    }
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i]
      s.userData.v.y -= 4 * dt
      s.position.addScaledVector(s.userData.v, dt)
      s.userData.life -= dt
      if (s.userData.life <= 0 || s.position.y < 0.02) {
        scene.remove(s)
        sparks.splice(i, 1)
      }
    }
    ballRing.position.set(ball.position.x, 0.03, ball.position.z)
    ballPip.position.set(ball.position.x, ball.position.y + 0.28, ball.position.z)
    if ((crowdFrame = (crowdFrame + 1) % 2) === 0) {
      animateCrowd((snap && snap.phase === 'celebrate') || (replay && replay.cheer > demoT) || (watchSnap && watchSnap.phase === 'celebrate'))
    }
    renderer.render(scene, camera)
    requestAnimationFrame(frame)
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.target !== canvas || mode === 'match') return
    dragging = true
    lastX = e.clientX
  })
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return
    orbit -= (e.clientX - lastX) * 0.005
    lastX = e.clientX
  })
  window.addEventListener('pointerup', () => { dragging = false })
  window.addEventListener('resize', resize)
  resize()
  requestAnimationFrame(frame)

  return {
    get aimYaw() { return aimYaw },
    crosshairPoint,
    resize,
    setDemo() {
      mode = 'demo'
      replay = null
      watchSnap = null
      fly.on = false
      renderer.setPixelRatio(1)
      renderer.shadowMap.enabled = false
      snap = null
      pred = null
      for (const [id, duck] of ducks) {
        if (id === 'demo') continue
        scene.remove(duck.root)
        ducks.delete(id)
        shown.delete(id)
      }
    },
    setMatch(nextId) {
      mode = 'match'
      replay = null
      renderer.setPixelRatio(pixelCap(simple))
      if (!phoneScreen()) renderer.shadowMap.enabled = true
      meId = String(nextId)
      pred = null
      orbit = 0
      camYaw = 0
    },
    pushSnap(next, input) {
      const prevBall = snap && snap.ball
      snap = next
      const nowT = performance.now()
      for (const p of next.players) {
        if (String(p.id) === meId) continue
        remember(p.id, p.x, p.z, p.yaw, nowT)
        const prev = trails.get(p.id)
        const jump = prev ? Math.hypot(p.x - prev.bx, p.z - prev.bz) : 0
        const correcting = prev && prev.bt > nowT && jump < 0.8
        trails.set(p.id, !prev
          ? { ax: p.x, az: p.z, ay: p.yaw, at: nowT, bx: p.x, bz: p.z, by: p.yaw, bt: nowT }
          : correcting
            ? { ax: prev.ax, az: prev.az, ay: prev.ay, at: prev.at, bx: p.x, bz: p.z, by: p.yaw, bt: prev.bt }
            : {
              ax: prev.bx,
              az: prev.bz,
              ay: prev.by,
              at: jump > 0.8 ? nowT : prev.bt,
              bx: p.x,
              bz: p.z,
              by: p.yaw,
              bt: nowT + (jump > 0.8 ? 380 : 0),
            })
      }
      if (next.ball) {
        const released = prevBall && prevBall.owner && !next.ball.owner
        ballTrail = !ballTrail || released
          ? { ax: next.ball.x, ay: next.ball.y, az: next.ball.z, at: nowT, bx: next.ball.x, by: next.ball.y, bz: next.ball.z, bt: nowT }
          : { ax: ballTrail.bx, ay: ballTrail.by, az: ballTrail.bz, at: ballTrail.bt, bx: next.ball.x, by: next.ball.y, bz: next.ball.z, bt: nowT }
        if (released) {
          ballTrail.ax = ballShown.x
          ballTrail.ay = ballShown.y
          ballTrail.az = ballShown.z
        }
      }
      const me = next.players.find((p) => p.id === meId)
      if (!me) return
      if (!pred) {
        pred = {
          x: me.x,
          z: me.z,
          yaw: me.yaw,
          vx: me.vx,
          vz: me.vz,
          stamina: me.stamina,
          cmd: input || { mx: 0, mz: 0, sprint: false },
          stun: 0,
          slideT: 0,
          slideCd: 0,
          spinning: 0,
          spinCd: 0,
          diving: 0,
          diveCd: 0,
          pickupLock: 0,
          kickT: 0,
          sprinting: false,
          team: me.team,
          id: me.id,
        }
        camYaw = me.yaw
      }
      if (input) pred.cmd = input
      const err = Math.hypot(pred.x - me.x, pred.z - me.z)
      if (err > 6) {
        pred.x = me.x
        pred.z = me.z
        pred.yaw = me.yaw
        pred.vx = me.vx
        pred.vz = me.vz
      }
      pred.team = me.team
      pred.stamina = me.stamina
    },
    setInput(input) {
      if (pred) pred.cmd = input
    },
    setInputSource(fn) { inputSource = fn },
    addAim(delta) { camYaw += delta; aimHold = performance.now() },
    setLookDrag(on) { lookDrag = !!on; if (on) aimHold = performance.now() },
    setBehind(on) { lookBehind = !!on },
    setFirstPerson(on) { firstPerson = !!on },
    loadReplay(frames, field) {
      mode = 'replay'
      fly.on = false
      replay = { frames: frames || [], field, time: 0, playing: true, cheer: 0 }
      snap = null
      renderer.setPixelRatio(1)
      renderer.shadowMap.enabled = false
      resize()
    },
    enableFly() {
      fly.on = true
      const dir = new THREE.Vector3()
      camera.getWorldDirection(dir)
      fly.yaw = Math.atan2(dir.x, dir.z)
      fly.pitch = Math.max(-1.2, Math.min(1.2, Math.asin(Math.max(-1, Math.min(1, dir.y)))))
    },
    disableFly() { fly.on = false },
    showWatch(next) {
      mode = 'watch'
      replay = null
      watchSnap = next
      if (!fly.on) {
        fly.on = true
        fly.yaw = 0.4
        fly.pitch = -0.35
        camera.position.set(0, 3.2, -4.5)
      }
    },
    nudgeFly(dx, dy) {
      fly.yaw -= dx
      fly.pitch = Math.max(-1.2, Math.min(1.2, fly.pitch - dy))
    },
    setFlyMove(next) {
      fly.f = next.f || 0
      fly.s = next.s || 0
      fly.u = next.u || 0
      fly.fast = !!next.fast
    },
    replayPlaying(on) {
      if (!replay) return false
      if (on != null) replay.playing = !!on
      return !!replay.playing
    },
    seekReplay(time) {
      if (!replay) return 0
      const end = replay.frames.length ? (replay.frames[replay.frames.length - 1].t || 0) : 0
      replay.time = Math.max(0, Math.min(end, Number(time) || 0))
      return replay.time
    },
    replayClock() {
      if (!replay) return { time: 0, end: 0, playing: false }
      const end = replay.frames.length ? (replay.frames[replay.frames.length - 1].t || 0) : 0
      return { time: replay.time || 0, end, playing: !!replay.playing }
    },
    setDriveFollow(fn) { driveFollow = fn },
    snapBehind() {
      const me = shown.get(meId)
      if (me) camYaw = me.yaw
      lookDrag = false
    },
    setNamer(fn) { namer = fn || ((_id, name) => name) },
    celebrate(at) {
      const count = phoneScreen() ? 6 : 16
      for (let i = 0; i < count; i++) {
        const m = new THREE.Mesh(
          sparkGeo,
          new THREE.MeshStandardMaterial({ color: i % 2 ? '#ff6a1a' : '#ffd166', roughness: 0.4 }),
        )
        m.position.set(at?.x || 0, 0.3, at?.z || 0)
        m.userData.v = new THREE.Vector3((Math.random() - 0.5) * 1.6, 1.2 + Math.random(), (Math.random() - 0.5) * 1.6)
        m.userData.life = 1.3
        scene.add(m)
        sparks.push(m)
      }
    },
    stop() { running = false },
    setQuality(low) {
      simple = !!low
      const alias = renderer.getContext().getContextAttributes()?.antialias
      if (!!alias === simple) {
        renderer.dispose()
        renderer = makeRenderer(canvas, simple)
      } else {
        renderer.setPixelRatio(pixelCap(simple))
      }
      retint(scene, simple)
      resize()
    },
  }
}
