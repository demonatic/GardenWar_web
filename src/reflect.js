// 平面反射：把场景按水平面镜像后渲染到离屏纹理，供地面积水映出周围的树、房子和角色。
// 镜像相机用「斜近裁剪面」把水面以下的几何体裁掉（不依赖着色器裁剪面，材质不必为此重新编译）。
import * as THREE from 'three';

const _n = new THREE.Vector3(0, 1, 0);
const _cp = new THREE.Vector3(), _rp = new THREE.Vector3(), _rot = new THREE.Matrix4();
const _look = new THREE.Vector3(), _view = new THREE.Vector3(), _target = new THREE.Vector3();
const _plane = new THREE.Plane(), _clip = new THREE.Vector4(), _q = new THREE.Vector4();

export class PlanarReflection {
  constructor(renderer, scene, y = 0, clip = null) {
    this.renderer = renderer;
    this.scene = scene;
    this.y = y; // 反射平面高度
    this.clip = clip; // 倒影通道里把草叶顶点钳到水面以上用的 uniform（值 = 水面高度；0 = 不钳）
    this.camera = new THREE.PerspectiveCamera();
    this.textureMatrix = new THREE.Matrix4(); // 世界坐标 → 反射贴图 uv（齐次）
    this.target = null;
    this.scale = 0.5; // 反射贴图相对主画面的分辨率比例
    this.enabled = true;
    this.hidden = [];
    this.lod = null; // 倒影通道里草叶的疏密参数（uniform）：渲染倒影那一遍时把距离倍率放大，草叶更稀更宽
    this.lodBias = 2.4;
    this.lodWidth = 1.5;
    this.grassUpdate = null; // (camera, lodBias) => void：倒影通道前按更大的距离给草叶减密，画完恢复
  }

  /** 按主画面像素尺寸重建反射贴图 */
  setSize(w, h) {
    const tw = Math.max(2, Math.round(w * this.scale)), th = Math.max(2, Math.round(h * this.scale));
    if (this.target && this.target.width === tw && this.target.height === th) return;
    if (this.target) this.target.dispose();
    this.target = new THREE.WebGLRenderTarget(tw, th, { type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: true }); // 模板缓冲：倒影里的击杀者轮廓同样只画最外面一圈
    this.target.texture.name = 'reflection';
  }

  /** 渲染倒影；镜头贴地或低于水面时跳过（沿用上一帧的贴图） */
  render(camera) {
    if (!this.enabled || !this.target) return false;
    const r = this.renderer, cam = this.camera;
    camera.updateMatrixWorld();
    _cp.setFromMatrixPosition(camera.matrixWorld);
    if (_cp.y < this.y + 0.05) return false;
    _rp.set(0, this.y, 0);
    // 镜像相机：位置与朝向都按水面翻转
    _view.subVectors(_rp, _cp).reflect(_n).negate().add(_rp);
    _rot.extractRotation(camera.matrixWorld);
    _look.set(0, 0, -1).applyMatrix4(_rot).add(_cp);
    _target.subVectors(_rp, _look).reflect(_n).negate().add(_rp);
    cam.position.copy(_view);
    cam.up.set(0, 1, 0).applyMatrix4(_rot).reflect(_n);
    cam.lookAt(_target);
    cam.near = camera.near; cam.far = camera.far;
    cam.updateMatrixWorld();
    cam.projectionMatrix.copy(camera.projectionMatrix);
    // 贴图矩阵：世界坐标 → 反射贴图 uv（用未改动的投影矩阵）
    this.textureMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    this.textureMatrix.multiply(cam.projectionMatrix).multiply(cam.matrixWorldInverse);
    // 斜近裁剪面：将近裁剪面换成水面，水下的东西不会出现在倒影里
    _plane.setFromNormalAndCoplanarPoint(_n, _rp).applyMatrix4(cam.matrixWorldInverse);
    _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant);
    const pm = cam.projectionMatrix.elements;
    _q.x = (Math.sign(_clip.x) + pm[8]) / pm[0];
    _q.y = (Math.sign(_clip.y) + pm[9]) / pm[5];
    _q.z = -1.0;
    _q.w = (1.0 + pm[10]) / pm[14];
    _clip.multiplyScalar(2.0 / _clip.dot(_q));
    pm[2] = _clip.x; pm[6] = _clip.y; pm[10] = _clip.z + 1.0 - 0.003; pm[14] = _clip.w;
    // 倒影里不要半透明物体（粒子、水面、光柱、玻璃）
    this._hide(this.scene);
    const prev = r.getRenderTarget();
    r.setRenderTarget(this.target);
    if (this.clip) this.clip.value = this.y;
    if (this.lod) { this.lod.value.y = this.lodBias; this.lod.value.w = this.lodWidth; }
    if (this.grassUpdate) this.grassUpdate(camera, this.lodBias);
    r.render(this.scene, cam);
    if (this.clip) this.clip.value = 0;
    if (this.lod) { this.lod.value.y = 1; this.lod.value.w = 1; }
    if (this.grassUpdate) this.grassUpdate(camera, 1);
    r.setRenderTarget(prev);
    for (let i = 0; i < this.hidden.length; i++) this.hidden[i].visible = true;
    this.hidden.length = 0;
    return true;
  }

  _hide(o) {
    const m = o.material;
    if (o.visible && (o.userData.noReflect || o.isPoints || o.isSprite || o.isLine || (m && !Array.isArray(m) && m.transparent))) {
      o.visible = false; this.hidden.push(o); return;
    }
    const c = o.children;
    for (let i = 0; i < c.length; i++) this._hide(c[i]);
  }

  dispose() {
    if (this.target) this.target.dispose();
    this.target = null;
  }
}
