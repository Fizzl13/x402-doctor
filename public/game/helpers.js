// The two helpers you can see: a white one that checks a shop (x402 Doctor) and an amber one that reads what you sign (Presign Guard).
import * as THREE from 'three';
const V3 = THREE.Vector3, C = THREE.Color, clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)), smooth = (a, b, x) => { x = clamp((x - a) / (b - a)); return x * x * (3 - 2 * x); };
const FLY = .26, SWEEP = .62, BACK = .4;
export class Helpers {
  constructor(W) {
    this.W = W; const SW = W.kit.shop.SW; this.list = [0, 1].map(() => ({ want: false, s: 0, p: new V3(), job: null }));
    this.beamM = new THREE.ShaderMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uX: { value: 0 }, uA: { value: 0 }, uCol: { value: new C(.38, 1, .76) } }, vertexShader: 'varying vec2 vU;void main(){vU=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}', fragmentShader: 'uniform float uX,uA;uniform vec3 uCol;varying vec2 vU;void main(){float d=uX-vU.x,l=exp(-abs(d)*150.)*3.2+step(0.,d)*exp(-d*7.)*.30;vec2 g=abs(fract(vU*vec2(49.,30.))-.5);l+=step(0.,d)*exp(-d*5.)*smoothstep(.46,.5,max(g.x,g.y))*.30;float e=smoothstep(0.,.03,vU.y)*smoothstep(1.,.94,vU.y);gl_FragColor=vec4(uCol*l*uA*e,1.);}' });
    this.beam = new THREE.Mesh(new THREE.PlaneGeometry(SW, 2.75), this.beamM); this.beam.layers.set(1); this.beam.renderOrder = 5; this.beam.visible = false; W.scene.add(this.beam);
    this.ringM = new THREE.MeshBasicMaterial({ color: new C(3.4, 1.7, .35), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }); this.ring = new THREE.Mesh(new THREE.RingGeometry(.94, 1, 72), this.ringM); this.ring.layers.set(1); this.ring.renderOrder = 7; this.ring.visible = false; W.scene.add(this.ring); this.ringT = 9;
  }
  reset() { for (const h of this.list) { h.want = false; h.s = 0; h.job = null; } this.beam.visible = this.ring.visible = false; this.ringT = 9; }
  // beside the till, never over the price; on a tall screen a little smaller and closer to the bubble
  get spot() { return this.W.cam.aspect < .8 ? [1.6, .88] : [1.12, 1.12]; }
  set(doctor, guard) { this.list[0].want = !!doctor; this.list[1].want = !!guard; }
  // the Doctor flies to the front, a line of light goes over the whole shop, and the answer stays there as a stamp
  scan(shop, ok, door) { const h = this.list[0]; if (h.s < .05) h.p.copy(this.W.bp); h.job = { t: 0, shop, ok, door }; h.s = Math.max(h.s, .3); const b = this.beam, SW = this.W.kit.shop.SW; b.position.copy(shop.at(SW / 2, 1.42, -.42)); b.quaternion.copy(shop.g.quaternion); this.beamM.uniforms.uCol.value.setRGB(...(ok || door >= 0 ? [.38, 1, .76] : [1, .42, .34])); }
  stop(shop) { const h = this.list[1]; if (h.s < .05) h.p.copy(this.W.bp); h.s = Math.max(h.s, .5); h.job = { t: 0, shop }; this.ringT = 0; this.stamp(shop, 'NOT SIGNED', 'Presign Guard', '#f7b65c', ...this.spot); }
  stamp(s, big, small, col, x, w) {
    const W = this.W, t = W.canvasTex(1000, 460, (c, w_, h) => { c.fillStyle = 'rgba(3,9,10,.86)'; c.beginPath(); c.roundRect(14, 14, w_ - 28, h - 28, 46); c.fill(); c.strokeStyle = col; c.lineWidth = 16; c.stroke(); c.lineWidth = 5; c.beginPath(); c.roundRect(40, 40, w_ - 80, h - 80, 28); c.stroke(); c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillStyle = col; let f = 230; do { c.font = `700 ${f}px "Plex Cond"`; f -= 6; } while (c.measureText(big).width > w_ - 170); c.fillText(big, w_ / 2, 200); c.font = '600 74px "Plex Cond"'; c.fillStyle = '#f4f8f7'; c.fillText(small, w_ / 2, 362); });
    const m = W.card(w, w * .46, t, { alpha: 1, glow: .95 }); m.material.opacity = 1; m.rotation.z = -.10; m.renderOrder = 4; if (s.flat) { m.position.set(x, 1.42, .06); s.flat.add(m); } else { m.position.set(x, s.def.doors ? 1.40 : 1.36, .52); s.g.add(m); } s.stamps = [...(s.stamps || []), { m, t: 0 }];
  }
  // where they float when they have nothing to do: beside the bubble, on the side of the street
  step(dt, i0) {
    const W = this.W, T = W.time, q = W.cam.quaternion, right = new V3(1, 0, 0).applyQuaternion(q), out = [];
    this.list.forEach((h, i) => {
      const home = W.ball.position.clone().addScaledVector(right, i ? -.44 : .44).add(new V3(0, (i ? .20 : .30) + Math.sin(T * 1.9 + i * 2) * .025, 0)); let goal = home, k = 10;
      if (h.job) {
        const j = h.job, s = j.shop; j.t += dt;
        if (i === 0) {
          const u = clamp((j.t - FLY) / SWEEP), SW = W.kit.shop.SW, a = s.at(.25 + u * (SW - .5), 1.75 + Math.sin(u * 9) * .12, -.95); if (j.t < FLY + SWEEP) { goal = a; k = 22; } this.beam.visible = j.t > FLY * .6 && j.t < FLY + SWEEP + .3; this.beamM.uniforms.uX.value = u * 1.02; this.beamM.uniforms.uA.value = smooth(FLY * .6, FLY, j.t) * (1 - smooth(FLY + SWEEP, FLY + SWEEP + .3, j.t));
          if (!j.done && j.t >= FLY + SWEEP * .8) { j.done = 1; if (s.def.doors) this.stamp(s, 'GO', 'x402 Doctor', '#61f5c3', s.doorX[j.door], .84); else this.stamp(s, j.ok ? 'GO' : 'NO GO', 'x402 Doctor', j.ok ? '#61f5c3' : '#ff7261', ...this.spot); W.onStamp?.(j.ok || j.door >= 0); }
          if (j.t > FLY + SWEEP + BACK) h.job = null;
        } else { const f = Math.sin(clamp(j.t / .9) * Math.PI); goal = home.clone().lerp(s.at(2.2, 1.35, -1.5), f * .75); k = 16; if (j.t > .9) h.job = null; }
      }
      const want = h.want || h.job ? 1 : 0; h.s += (want - h.s) * Math.min(1, dt * 5); if (!want && h.s < .01) { h.s = 0; h.p.copy(home); } h.p.lerp(goal, 1 - Math.exp(-dt * k)); out.push(h);
    });
    this.ringT += dt; const r = this.ring; r.visible = this.ringT < .7; if (r.visible) { r.position.copy(W.ball.position); r.quaternion.copy(q); r.scale.setScalar(.32 + smooth(0, .7, this.ringT) * 1.5); this.ringM.opacity = 1 - this.ringT / .7; }
    for (const s of W.shops) for (const z of s.stamps || []) if (z.t < 1) { z.t = Math.min(1, z.t + dt / .22); z.m.scale.setScalar(1 + 1.1 * (1 - z.t) * (1 - z.t)); z.m.material.opacity = z.t; }
    return out;
  }
}
