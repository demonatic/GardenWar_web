// 自由镜头：观战模式与截图模式共用同一套操作——按住鼠标拖动转视角，WASD 沿视线方向飞（左右平移），空格升 / C 降，Shift 加速
import * as THREE from 'three';
import { clamp, damp, dirFromYawPitch } from './util.js';

export const FREE_SPEED = 9;     // 米 / 秒
export const FREE_FAST = 2.6;    // Shift 加速倍率
export const FREE_LOOK = 0.0026; // 鼠标灵敏度（弧度 / 像素），再乘以设置里的灵敏度
const MIN_Y = 0.4, MAX_Y = 60;   // 高度范围（米）
const PITCH_MAX = 1.5;

const _d = new THREE.Vector3(), _v = new THREE.Vector3();

export class FreeCam {
  constructor() {
    this.pos = new THREE.Vector3(); // 机位
    this.vel = new THREE.Vector3(); // 速度：带一点惯性，松开按键后滑行一小段
    this.yaw = 0; this.pitch = 0;
  }

  /** 接手当前机位：位置与朝向原样接过来 */
  adopt(cam) {
    this.pos.copy(cam.position); this.vel.set(0, 0, 0);
    cam.getWorldDirection(_d);
    this.yaw = Math.atan2(_d.x, _d.z);
    this.pitch = clamp(Math.asin(clamp(_d.y, -1, 1)), -PITCH_MAX, PITCH_MAX);
  }

  /** 鼠标位移（像素）→ 转视角。sens 是设置里的鼠标灵敏度，invertY 是上下反转 */
  look(dx, dy, sens = 1, invertY = false) {
    const s = FREE_LOOK * sens;
    this.yaw -= dx * s;
    this.pitch = clamp(this.pitch - dy * s * (invertY ? -1 : 1), -PITCH_MAX, PITCH_MAX);
  }

  /** 按键飞一帧：f 前 / 后（沿视线方向），r 右 / 左（水平平移），u 上 / 下；fast = 按着 Shift；bounds = 地图范围 */
  fly(dt, f, r, u, fast, bounds) {
    dirFromYawPitch(_d, this.yaw, this.pitch);
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    _v.set(_d.x * f - cy * r, _d.y * f + u, _d.z * f + sy * r); // 屏幕右方 = (-cos yaw, 0, sin yaw)
    if (_v.lengthSq() > 1) _v.normalize();
    _v.multiplyScalar(FREE_SPEED * (fast ? FREE_FAST : 1));
    this.vel.x = damp(this.vel.x, _v.x, 12, dt); this.vel.y = damp(this.vel.y, _v.y, 12, dt); this.vel.z = damp(this.vel.z, _v.z, 12, dt);
    this.pos.addScaledVector(this.vel, dt);
    if (bounds) {
      this.pos.x = clamp(this.pos.x, bounds.minX + 1, bounds.maxX - 1);
      this.pos.z = clamp(this.pos.z, bounds.minZ + 1, bounds.maxZ - 1);
    }
    this.pos.y = clamp(this.pos.y, MIN_Y, MAX_Y);
  }

  /** 把机位与朝向写回相机 */
  apply(cam) {
    dirFromYawPitch(_d, this.yaw, this.pitch);
    cam.position.copy(this.pos);
    cam.up.set(0, 1, 0);
    cam.lookAt(this.pos.x + _d.x, this.pos.y + _d.y, this.pos.z + _d.z);
  }
}
