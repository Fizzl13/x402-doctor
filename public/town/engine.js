// The camera and the picture behind Trust City: evening sky, shadows, reflections in the canals, shade in corners, haze, glow and
// film-like colours. The city itself is in city.js.
import * as THREE from '../vendor/three-town.js?v=1';
const { HDRLoader } = THREE;
const V3 = THREE.Vector3, TAU = Math.PI * 2, v = (value) => ({ value });
export const QUALITY = {
  low: { scale: .75, ao: false, samples: 0, shadow: 2048, mirror: 0, near: 45, trees: 70, people: 4, pixels: 1.1e6 },
  mid: { scale: 1, ao: true, samples: 4, shadow: 4096, mirror: .5, near: 80, trees: 130, people: 10, pixels: 2.2e6 },
  high: { scale: 1, ao: true, samples: 4, shadow: 4096, mirror: .8, near: 130, trees: 230, people: 16, pixels: 5e6 } };
export const WATER = -1.9;
const NOISE = `float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
  float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),f.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x),f.y);}`;
export { NOISE };
const SKY_VERTEX = 'varying vec3 d;void main(){d=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}';

export class Engine {
  constructor(canvas, opt = {}) {
    this.canvas = canvas; this.quality = opt.quality || 'mid'; this.q = QUALITY[this.quality]; this.motion = opt.motion !== false; this.media = opt.media || '/media/town/'; this.time = 0; this.dyn = 1; this.exposure = 1.26;
    const r = this.r = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, preserveDrawingBuffer: Boolean(opt.keep) }); r.toneMapping = THREE.NoToneMapping; r.outputColorSpace = THREE.LinearSRGBColorSpace; r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap; r.info.autoReset = false; r.setPixelRatio(1);
    this.scene = new THREE.Scene(); this.cam = new THREE.PerspectiveCamera(42, 1, .15, 4200); this.cam.layers.enable(1); this.mir = new THREE.PerspectiveCamera(); this.pvp = new THREE.Matrix4(); this.u = { uTime: v(0), uSel: v(-1), uHov: v(-1), uCat: v(-1), uNet: v(-1), uDark: v(0) }; this.tex = {}; this.rts = [];
  }
  async load(names, progress = () => {}) {
    const an = Math.min(8, this.r.capabilities.getMaxAnisotropy()), tl = new THREE.TextureLoader(); let done = 0; const step = () => progress(++done / (names.length + 2));
    const one = async (n) => { const t = await tl.loadAsync(`${this.media}${n}.webp?v=1`); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = an; t.colorSpace = n.endsWith('-n') ? THREE.NoColorSpace : THREE.SRGBColorSpace; this.tex[n] = t; step(); };
    const sky = async () => { const t = await tl.loadAsync(`${this.media}sky.webp?v=1`); t.wrapS = THREE.RepeatWrapping; t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; this.skyT = t; step(); };
    const hdr = async () => { this.hdr = await new HDRLoader().loadAsync(`${this.media}sky.hdr?v=1`); step(); };
    await Promise.all([...names.map(one), sky(), hdr()]); this.setSky();
  }
  // The scanned evening sky gives the background, the light from above and what glass and water reflect; the sun stands where it is in the scan.
  setSky() {
    const t = this.hdr, d = t.image.data, w = t.image.width, h = t.image.height; let best = 0, bi = 0; for (let y = 4; y < h * .52; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, l = THREE.DataUtils.fromHalfFloat(d[i]) + THREE.DataUtils.fromHalfFloat(d[i + 1]); if (l > best) { best = l; bi = y * w + x; } }
    const az = ((bi % w + .5) / w - .5) * TAU, el = 17 * Math.PI / 180; this.sunDir = new V3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)); this.sunAz = az;
    t.mapping = THREE.EquirectangularReflectionMapping; const s = new THREE.Scene(), m = new THREE.ShaderMaterial({ side: THREE.BackSide, uniforms: { t: v(t) }, vertexShader: SKY_VERTEX, fragmentShader: `uniform sampler2D t;varying vec3 d;
      void main(){vec3 n=normalize(d);float y=max(n.y,.012);vec2 uv=vec2(atan(n.z,n.x)*.15915494+.5,asin(clamp(y,-1.,1.))*.31830989+.5);vec3 c=min(textureGrad(t,uv,vec2(.0005,0.),vec2(0.,.0005)).rgb,vec3(9.));float l=dot(c,vec3(.3,.6,.1)),sa=clamp((c.r-c.b)/max(c.r,.02),0.,1.);c.g*=1.-.30*smoothstep(.25,.95,sa);c.b+=c.r*.10*sa;c=mix(vec3(l),c,1.10);c=mix(c,c*vec3(.55,.58,.72),smoothstep(0.,-.35,n.y)*.8);gl_FragColor=vec4(c,1.);}` });
    const old = new THREE.Mesh(new THREE.SphereGeometry(10, 48, 32), m); s.add(old); const e = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType }); new THREE.CubeCamera(.1, 50, e).update(this.r, s); s.remove(old);
    const f = new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, uniforms: { t: v(this.skyT), dip: this.dip = v(0) }, vertexShader: SKY_VERTEX, fragmentShader: `uniform sampler2D t;uniform float dip;varying vec3 d;
      void main(){vec3 n=normalize(d);vec2 uv=vec2(atan(n.z,n.x)*.15915494+.5,clamp(asin(clamp(n.y+dip,-1.,1.))/1.1781,.004,.995));vec3 c=textureLod(t,uv,0.).rgb;c*=c*2.2;gl_FragColor=vec4(c,1.);}` });
    s.add(new THREE.Mesh(new THREE.SphereGeometry(10, 48, 32), f)); this.dome = new THREE.Mesh(new THREE.SphereGeometry(3900, 48, 32), f); this.dome.layers.set(1); this.dome.renderOrder = -9; this.dome.frustumCulled = false; this.scene.add(this.dome);
    const rt = new THREE.WebGLCubeRenderTarget(512, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter }); new THREE.CubeCamera(.1, 50, rt).update(this.r, s); this.skyCube = rt.texture; this.scene.environment = new THREE.PMREMGenerator(this.r).fromCubemap(e.texture).texture; this.scene.environmentIntensity = .52;
    const L = this.sun = new THREE.DirectionalLight(new THREE.Color(1, .60, .30), 8.6); L.castShadow = true; L.shadow.mapSize.set(this.q.shadow, this.q.shadow); this.scene.add(L, L.target); this.r.shadowMap.autoUpdate = false;
  }
  // The shadow map covers the whole city from above, or the streets around you.
  shadows(x, z, half, force) {
    const s = this.sunAt; if (!force && s && Math.abs(s[2] - half) < half * .25 && Math.hypot(s[0] - x, s[1] - z) < half * .3) return; this.sunAt = [x, z, half]; const L = this.sun, el = Math.max(.42, Math.min(1, 130 / half));
    L.target.position.set(x, 0, z); L.target.updateMatrixWorld(); L.position.copy(this.sunDir).multiplyScalar(half * 1.6 + 120).add(L.target.position); Object.assign(L.shadow.camera, { left: -half, right: half, top: half * el, bottom: -half * el, near: 10, far: half * 3.2 + 260 }); L.shadow.camera.updateProjectionMatrix(); L.shadow.bias = -.0004; L.shadow.normalBias = half > 300 ? .35 : .06; this.r.shadowMap.needsUpdate = true;
  }
  passes() {
    const fs = (f, u) => new THREE.ShaderMaterial({ uniforms: u, depthTest: false, depthWrite: false, vertexShader: 'varying vec2 vU;void main(){vU=uv;gl_Position=vec4(position.xy,0.,1.);}', fragmentShader: `varying vec2 vU;\n${f}` }); this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); this.quad.frustumCulled = false; this.qs = new THREE.Scene(); this.qs.add(this.quad); this.qc = new THREE.Camera(); const v2 = () => v(new THREE.Vector2());
    // shade where walls and ground meet
    this.aoM = fs(`uniform sampler2D tD;uniform vec2 uPx;uniform mat4 uP,uIP;vec3 vpos(vec2 u){vec4 p=uIP*vec4(vec3(u,texture2D(tD,u).r)*2.-1.,1.);return p.xyz/p.w;}${NOISE}
      void main(){vec3 p=vpos(vU);if(p.z<-90.){gl_FragColor=vec4(1.);return;}vec3 r=vpos(vU+vec2(uPx.x,0.))-p,l=p-vpos(vU-vec2(uPx.x,0.)),t=vpos(vU+vec2(0.,uPx.y))-p,b=p-vpos(vU-vec2(0.,uPx.y));vec3 n=normalize(cross(abs(r.z)<abs(l.z)?r:l,abs(t.z)<abs(b.z)?t:b));float a=h21(gl_FragCoord.xy*.37)*3.14159,o=0.,R=.8;
      for(int i=0;i<4;i++){float an=a+float(i)*.7854;vec2 d=vec2(cos(an),sin(an))*R*uP[1][1]*.5/-p.z*vec2(uPx.x/uPx.y,1.);d=clamp(d,vec2(-.18),vec2(.18));for(int s=-1;s<=1;s+=2){float h=0.;for(int k=1;k<=4;k++){float q=(float(k)-.5*h21(gl_FragCoord.yx*.51+float(k)))/4.;vec3 w=vpos(vU+d*q*float(s))-p;float L=length(w);h=max(h,(dot(w,n)/L-.12)*smoothstep(R*1.4,R*.3,L));}o+=h;}}gl_FragColor=vec4(vec3(1.-clamp(o/8.*1.5,0.,.92)),1.);}`, { tD: v(null), uPx: v2(), uP: v(null), uIP: v(null) });
    // evening air between you and the far side
    this.hazeM = fs(`uniform sampler2D tC,tD,tA;uniform float uAO,uHz;uniform samplerCube tS;uniform mat4 uIP,uCW;uniform vec3 uCam;uniform vec2 uPx;
      void main(){float z=texture2D(tD,vU).r;vec4 q=uIP*vec4(vec3(vU,z)*2.-1.,1.);vec3 p=q.xyz/q.w,c=texture2D(tC,vU).rgb;float T=length(p);vec3 d=(uCW*vec4(p/T,0.)).xyz;
      if(uAO>.5&&T<90.){float a=0.,w=0.;for(int x=-1;x<=2;x++)for(int y=-1;y<=2;y++){vec2 o=(vec2(x,y)-.5)*uPx*2.;vec4 s=uIP*vec4(vec3(vU+o,texture2D(tD,vU+o).r)*2.-1.,1.);float k=exp(-abs(s.z/s.w-p.z)*7./(1.-p.z*.12))+1e-4;a+=texture2D(tA,vU+o).r*k;w+=k;}a/=w;c*=mix(1.,a,.9*smoothstep(90.,55.,T)*smoothstep(3.,.6,dot(c,vec3(.33))));}
      vec3 hz=min(textureLod(tS,normalize(vec3(d.x,.07,d.z)),4.5).rgb,vec3(1.1))*.85;float bg=step(.999999,z),y0=uCam.y,y1=uCam.y+d.y*T,k=.016,dn=abs(y1-y0)<.5?exp(-y0*k):(exp(-min(y0,y1)*k)-exp(-max(y0,y1)*k))/(k*abs(y1-y0)),f=(1.-exp(-min(T,3600.)*dn*uHz))*(1.-bg);f=max(f,smoothstep(1500.,3700.,T)*(1.-bg)*.92);gl_FragColor=vec4(min(mix(c,hz,f),vec3(40.)),1.);}`, { tC: v(null), tD: v(null), tA: v(null), uAO: v(0), uHz: v(.00012), uIP: v(null), uCW: v(null), uCam: v(new V3()), uPx: v2(), tS: v(this.skyCube) });
    this.dnM = fs('uniform sampler2D tC;uniform vec2 uPx;uniform float uT;void main(){vec3 s=vec3(0.);float w=0.;for(int x=-1;x<=1;x++)for(int y=-1;y<=1;y++){vec3 c=texture2D(tC,vU+vec2(x,y)*uPx).rgb;float l=max(c.r,max(c.g,c.b)),k=1./(1.+l*uT);s+=c*k;w+=k;}gl_FragColor=vec4(s/w,1.);}', { tC: v(null), uPx: v2(), uT: v(1) });
    this.upM = fs('uniform sampler2D tC;uniform vec2 uPx;void main(){vec3 s=vec3(0.);for(int x=-1;x<=1;x++)for(int y=-1;y<=1;y++)s+=texture2D(tC,vU+vec2(x,y)*uPx).rgb*(x==0?2.:1.)*(y==0?2.:1.);gl_FragColor=vec4(s/16.*.95,1.);}', { tC: v(null), uPx: v2() }); Object.assign(this.upM, { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, transparent: true });
    this.outM = fs(`uniform sampler2D tC,tB,tD;uniform mat4 uIVP,uPVP;uniform float uTime,uBlur,uExp;${NOISE}
      vec3 agx(vec3 v){v=mat3(.842479062253094,.0423282422610123,.0423756549057051,.0784335999999992,.878468636469772,.0784336,.0792237451477643,.0791661274605434,.879142973793104)*v;v=(clamp(log2(max(v,1e-10)),-12.47393,4.026069)+12.47393)/16.5;vec3 x=v*v,y=x*x;v=15.5*y*x-40.14*y*v+31.96*y-6.868*x*v+.4298*x+.1191*v-.00232;float l=dot(v,vec3(.2126,.7152,.0722));v=pow(max(v,0.),vec3(1.42));v=l+(v-l)*1.24;return mat3(1.19687900512017,-.0528968517574562,-.0529716355144438,-.0980208811401368,1.15190312990417,-.0980434501171241,-.0990297440797205,-.0989611768448433,1.15107367264116)*v;}
      void main(){vec3 c;if(uBlur>0.){vec4 w=uIVP*vec4(vec3(vU,texture2D(tD,vU).r)*2.-1.,1.);vec4 o=uPVP*(w/w.w);vec2 m=clamp((vU-(o.xy/o.w*.5+.5))*uBlur,vec2(-.03),vec2(.03));float j=h21(gl_FragCoord.xy)-.5;c=vec3(0.);for(int i=0;i<9;i++)c+=texture2D(tC,vU+m*((float(i)+j)/8.-.5)).rgb;c/=9.;}else c=texture2D(tC,vU).rgb;
      vec3 b=texture2D(tB,vU).rgb;c=mix(c,b,.030)+b*.018;vec2 q=vU-.5;c*=1.-dot(q,q)*.80;c=agx(c*uExp);float L=dot(c,vec3(.3,.6,.1));c+=vec3(.018,.006,-.008)*smoothstep(.35,.8,L);c+=(h21(gl_FragCoord.xy+fract(uTime*7.)*91.)-.5)*.018;gl_FragColor=vec4(clamp(c,0.,1.),1.);}`, { tC: v(null), tB: v(null), tD: v(null), uIVP: v(new THREE.Matrix4()), uPVP: v(new THREE.Matrix4()), uTime: this.u.uTime, uBlur: v(0), uExp: v(1) });
  }
  full(m, target) { this.quad.material = m; this.r.setRenderTarget(target); this.r.render(this.qs, this.qc); }
  setQuality(name) { this.quality = name; this.q = QUALITY[name]; this.dyn = 1; const s = this.sun.shadow; if (s.mapSize.x !== this.q.shadow) { s.mapSize.set(this.q.shadow, this.q.shadow); s.map?.dispose(); s.map = null; this.r.shadowMap.needsUpdate = true; } this.resize(); }
  resize(w = this.canvas.clientWidth || innerWidth, h = this.canvas.clientHeight || innerHeight) {
    if (!this.hazeM) return; const pr = Math.min(globalThis.devicePixelRatio || 1, this.maxRatio || 1.5), px = w * h * pr * pr, k = this.q.scale * pr * (px > this.q.pixels ? Math.sqrt(this.q.pixels / px) : 1) * this.dyn, W = this.W = Math.max(2, Math.round(w * k)), H = this.H = Math.max(2, Math.round(h * k)); this.r.setSize(W, H, false); this.cam.aspect = w / h; this.cam.updateProjectionMatrix(); for (const t of this.rts) t.dispose(); this.rts = [];
    const rt = (a, b, o = {}) => { const t = new THREE.WebGLRenderTarget(Math.max(2, Math.round(a)), Math.max(2, Math.round(b)), { type: THREE.HalfFloatType, depthBuffer: false, ...o }); this.rts.push(t); return t; };
    this.main = rt(W, H, { depthBuffer: true, samples: this.q.samples, depthTexture: new THREE.DepthTexture(W, H, THREE.UnsignedIntType) }); this.a = rt(W, H); this.ao = this.q.ao ? rt(W / 2, H / 2, { type: THREE.UnsignedByteType }) : null; this.ref = this.q.mirror ? rt(W * this.q.mirror, H * this.q.mirror, { depthBuffer: true }) : null; this.bl = []; let x = W / 2, y = H / 2; for (let i = 0; i < 6 && x > 8 && y > 8; i++, x /= 2, y /= 2) this.bl.push(rt(x, y)); this.hadPvp = false; this.onSize?.(W, H);
  }
  // the city once more, upside down, for the water
  mirror() {
    const r = this.r, cam = this.cam, m = this.mir, p = cam.position, f = new V3(0, 0, -1).applyQuaternion(cam.quaternion), y = 2 * WATER; m.position.set(p.x, y - p.y, p.z); m.up.set(0, 1, 0); m.lookAt(p.x + f.x, y - (p.y + f.y), p.z + f.z); m.updateMatrixWorld(); m.matrixWorldInverse.copy(m.matrixWorld).invert(); m.projectionMatrix.copy(cam.projectionMatrix); m.projectionMatrix.elements[9] *= -1; /* a slid picture slides the other way in the mirror */
    this.waterM.uniforms.uRM.value.set(.5, 0, 0, .5, 0, .5, 0, .5, 0, 0, .5, .5, 0, 0, 0, 1).multiply(m.projectionMatrix).multiply(m.matrixWorldInverse);
    const pl = new THREE.Plane(new V3(0, 1, 0), -WATER).applyMatrix4(m.matrixWorldInverse), cp = new THREE.Vector4(pl.normal.x, pl.normal.y, pl.normal.z, pl.constant), P = m.projectionMatrix.elements, q = new THREE.Vector4((Math.sign(cp.x) + P[8]) / P[0], (Math.sign(cp.y) + P[9]) / P[5], -1, (1 + P[10]) / P[14]); cp.multiplyScalar(2 / cp.dot(q)); P[2] = cp.x; P[6] = cp.y; P[10] = cp.z + 1; P[14] = cp.w;
    m.layers.set(0); r.setClearColor(0, 0); r.setRenderTarget(this.ref); r.clear(); r.render(this.scene, m); this.waterM.uniforms.tR.value = this.ref.texture;
  }
  render() {
    const r = this.r, cam = this.cam; r.info.reset(); cam.updateMatrixWorld(); cam.matrixWorldInverse.copy(cam.matrixWorld).invert(); const ip = cam.projectionMatrixInverse, low = cam.position.y < 70; r.autoClear = true; this.waterM.uniforms.uRef.value = 0; if (this.ref && cam.position.y < 150) { this.mirror(); this.waterM.uniforms.uRef.value = 1; }
    r.setRenderTarget(this.main); r.render(this.scene, cam); const D = this.main.depthTexture; if (this.ao && low) { const u = this.aoM.uniforms; u.tD.value = D; u.uPx.value.set(1 / this.W, 1 / this.H); u.uP.value = cam.projectionMatrix; u.uIP.value = ip; this.full(this.aoM, this.ao); }
    let u = this.hazeM.uniforms; u.tC.value = this.main.texture; u.tD.value = D; u.tA.value = this.ao?.texture || null; u.uAO.value = this.ao && low ? 1 : 0; u.uIP.value = ip; u.uCW.value = cam.matrixWorld; u.uCam.value.copy(cam.position); u.uPx.value.set(1 / this.W, 1 / this.H); this.full(this.hazeM, this.a);
    r.autoClear = false; let src = this.a.texture, w = this.W, h = this.H; this.bl.forEach((t, i) => { this.dnM.uniforms.tC.value = src; this.dnM.uniforms.uPx.value.set(1 / w, 1 / h); this.dnM.uniforms.uT.value = i ? 0 : .35; this.full(this.dnM, t); src = t.texture; w = t.width; h = t.height; }); for (let i = this.bl.length - 1; i > 0; i--) { const t = this.bl[i]; this.upM.uniforms.tC.value = t.texture; this.upM.uniforms.uPx.value.set(1 / t.width, 1 / t.height); this.full(this.upM, this.bl[i - 1]); }
    u = this.outM.uniforms; u.tC.value = this.a.texture; u.tB.value = this.bl[0].texture; u.tD.value = D; const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse); u.uIVP.value.copy(vp).invert(); u.uPVP.value.copy(this.pvp); u.uBlur.value = this.motion && this.hadPvp && this.flying ? .4 : 0; u.uExp.value = this.exposure; this.full(this.outM, null); this.pvp.copy(vp); this.hadPvp = true; r.autoClear = true;
  }
}
