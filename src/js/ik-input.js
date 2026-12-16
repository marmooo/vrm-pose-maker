/**
 * ik-input.js - IK の目標点をキャンバス上で指定・ドラッグする入力
 *
 *   - 「場所を指定」中: 画面を押すと、当たった場所(オブジェクト・モデルの表面、床)に目標点を置き、
 *     押したまま動かすと、そのあいだ目標点が追随する(手が付いてくる)。離したところで確定する。
 *     何にも当たらなければ、今の手足の位置を通る、画面に平行な面の上に置く。
 *   - 目標点の球(マーカー)をドラッグ: 同じように、表面の上を追随する。表面から外れたら、画面に平行な面の上を動く。
 *   - 動かしている腕自身の表面は、当たりとして数えない(手が自分の腕に吸い付かないように)。
 *
 * ボーン操作(bone-control.js)より先に判定するため、キャプチャ段階で受け、
 * 自分が使う入力だけ他へ伝えない。OrbitControls は、ボーン操作と同じく controls.enabled で止める。
 */
import * as THREE from "three";
import {
  bodyFromHit,
  IK_CHAINS,
  isArmHit,
  raycastFillingEyes,
  SURFACE_OFFSET,
} from "./ik.js";

export class IkInput {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} sceneManager Scene(camera, controls)
   * @param {import("./ik.js").IkManager} ik
   * @param {{getVrm:()=>object, pickPoint:(ray:THREE.Raycaster, reject:(p:THREE.Vector3)=>boolean)=>({point:THREE.Vector3,normal:THREE.Vector3}|null),
   *          onPlacingChange?:(chain:string|null)=>void}} callbacks
   */
  constructor(canvas, sceneManager, ik, callbacks) {
    this._canvas = canvas;
    this._scene = sceneManager;
    this._ik = ik;
    this._cb = callbacks;
    this._placing = null; // 目標点を置く最中の部位
    this._pickingFrom = null; // 体の点(モデルの上の点)を選ぶ最中の鎖
    this._grabbing = null; // 掴むものをクリックで選ぶ最中の鎖
    this._drag = null; // { chain, offset }
    this._pending = null; // 追随の更新待ち(画面の更新ごとに1回だけ処理する)
    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();

    canvas.addEventListener("mousedown", (e) => this._onDown(e, e), true);
    window.addEventListener("mousemove", (e) => this._onMove(e));
    window.addEventListener("mouseup", (e) => this._onUp(e));
    canvas.addEventListener("touchstart", (e) => {
      if (e.touches.length === 1) this._onDown(e, e.touches[0]);
    }, { capture: true, passive: false });
    window.addEventListener("touchmove", (e) => {
      if (e.touches.length === 1) this._onMove(e.touches[0]);
    }, { passive: false });
    window.addEventListener("touchend", (e) => this._onUp(e.changedTouches[0]));
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.cancelPlacing();
        this.cancelPickingFrom();
        this.cancelGrabbing();
      }
    });
  }

  get placing() {
    return this._placing;
  }

  /** @param {boolean} click true なら、ドラッグで追随させず、クリックだけで置く */
  beginPlacing(chain, click = IK_CHAINS[chain]?.body) {
    if (!IK_CHAINS[chain]) return;
    this.cancelGrabbing();
    this._placing = chain;
    this._placingClick = !!click;
    this._canvas.style.cursor = "crosshair";
    this._cb.onPlacingChange?.(chain);
  }

  get pickingFrom() {
    return this._pickingFrom;
  }

  /** 体の点を、モデルの上のクリックで選ぶ(ドラッグは使わない) */
  beginPickingFrom(chain) {
    if (!IK_CHAINS[chain]?.body) return;
    this.cancelPlacing();
    this._pickingFrom = chain;
    this._canvas.style.cursor = "crosshair";
    this._cb.onPlacingChange?.(null);
  }

  cancelPickingFrom() {
    if (!this._pickingFrom) return;
    this._pickingFrom = null;
    this._canvas.style.cursor = "";
    this._cb.onPlacingChange?.(null);
  }

  get grabbing() {
    return this._grabbing;
  }

  /** 掴むものを、画面のクリックで選ぶ。選んだら callbacks.onGrabPick(chain, ray) を呼ぶ */
  beginGrabbing(chain) {
    this.cancelPlacing();
    this.cancelPickingFrom();
    this._grabbing = chain;
    this._canvas.style.cursor = "crosshair";
    this._cb.onPlacingChange?.(null);
  }

  cancelGrabbing() {
    if (!this._grabbing) return;
    this._grabbing = null;
    this._canvas.style.cursor = "";
    this._cb.onPlacingChange?.(null);
  }

  cancelPlacing() {
    if (!this._placing) return;
    this._placing = null;
    this._canvas.style.cursor = "";
    this._cb.onPlacingChange?.(null);
  }

  _setRay(p) {
    const rect = this._canvas.getBoundingClientRect();
    this._ndc.set(
      ((p.clientX - rect.left) / rect.width) * 2 - 1,
      ((p.clientY - rect.top) / rect.height) * -2 + 1,
    );
    this._raycaster.setFromCamera(this._ndc, this._scene.camera);
    return this._raycaster;
  }

  /** 画面に平行で、point を通る面 */
  _cameraPlane(point) {
    const n = this._scene.camera.getWorldDirection(new THREE.Vector3());
    return new THREE.Plane().setFromNormalAndCoplanarPoint(n, point);
  }

  _swallow(e) {
    e.preventDefault?.();
    e.stopImmediatePropagation?.();
  }

  _onDown(e, p) {
    if (e.button !== undefined && e.button !== 0) return;
    const vrm = this._cb.getVrm();
    if (!vrm) return;
    if (this._grabbing) {
      // 何にも当たらなければ、選び直せる(カメラの操作はそのまま通す)
      const chain = this._grabbing;
      if (!this._cb.onGrabPick(chain, this._setRay(p))) return;
      this.cancelGrabbing();
      this._swallow(e);
      return;
    }
    if (this._pickingFrom) {
      const chain = this._pickingFrom;
      const ray = this._setRay(p);
      const meshes = [];
      vrm.scene.traverse((o) => {
        if (o.isSkinnedMesh && o.visible) meshes.push(o);
      });
      const hit = raycastFillingEyes(ray, meshes)[0];
      if (!hit) return; // モデルに当たらなければ、選び直せる(カメラの操作はそのまま通す)
      const from = bodyFromHit(vrm, hit, ray.ray.direction);
      // すね・足先は選べない(選び直せる)
      if (from && this._ik.setBodyFrom(vrm, chain, from)) {
        this.cancelPickingFrom();
      }
      this._swallow(e);
      return;
    }
    if (this._placing) {
      // 押した所に置いて、離すまで追随させる。ボーン選択やモデル移動には渡さない
      // (カメラ回転は OrbitControls が別の入力で受けるので、controls.enabled で止める)
      const chain = this._placing;
      this._cb.beforePlace?.(p);
      const placed = this._placementPoint(vrm, chain, p);
      // 何もない所は、奥行きが決まらず届かないことも多いので、置かない(指定は続ける。カメラの操作はそのまま通す)
      if (!placed) return;
      const had = this._ik.getTarget(vrm, chain);
      this._ik.setTarget(vrm, chain, placed.point, placed.normal);
      if (this._cb.keepAsPlaced?.()) this._ik.keepAsPlaced(vrm, chain);
      if (!had) this._ik.applyPending(vrm, chain); // 置く前に選んでおいた部位を使う
      this._ik.preferArm(vrm, chain);
      this._cb.afterPlace?.();
      if (this._placingClick) {
        // 体の点は、クリックだけで置く(ドラッグで追随はさせない)
        this._ik.beginFollow(vrm, chain);
        this._ik.endFollow(vrm, chain);
        this.cancelPlacing();
        this._ik.setActiveVrm(vrm);
        this._swallow(e);
        return;
      }
      this._beginDrag(chain, null);
      this._swallow(e);
      return;
    }
    const ray = this._setRay(p);
    // 掴んでいる手の丸は、画面に平行な面の上を、どこへでも引ける
    const handle = ray.intersectObjects(this._cb.grabHandles(), false)[0];
    if (handle) {
      this._pull = {
        side: handle.object.userData.side,
        plane: this._cameraPlane(handle.object.position),
      };
      this._scene.controls.enabled = false;
      this._swallow(e);
      return;
    }
    const markers = this._ik.activeMarkers();
    const hit = ray.intersectObjects(markers.map((m) => m.marker), false)[0];
    if (!hit) return;
    const chain = markers.find((m) => m.marker === hit.object).chain;
    const plane = this._cameraPlane(hit.object.position);
    const at = ray.ray.intersectPlane(plane, new THREE.Vector3());
    if (this._cb.supporting?.(chain)) {
      // 髪・服を載せている手の目標点は、画面に平行な面の上をどこへでも動かせる(持ち上げられる)
      this._lift = {
        chain,
        plane,
        offset: at ? hit.object.position.clone().sub(at) : new THREE.Vector3(),
      };
      this._ik.beginFollow(vrm, chain);
      this._scene.controls.enabled = false;
      this._swallow(e);
      return;
    }
    this._beginDrag(
      chain,
      at ? hit.object.position.clone().sub(at) : new THREE.Vector3(),
    );
    this._swallow(e);
  }

  _beginDrag(chain, offset) {
    const vrm = this._cb.getVrm();
    this._drag = {
      chain,
      offset: offset ?? new THREE.Vector3(),
    };
    // 置いてある点の丸をつかんで動かすとき(offset がある)は、微調整なので、手のひらの向きを保つ
    this._ik.beginFollow(vrm, chain, offset != null);
    this._scene.controls.enabled = false;
  }

  _onMove(p) {
    if (this._lift) {
      const vrm = this._cb.getVrm();
      const { chain, plane, offset } = this._lift;
      const at = this._setRay(p).ray.intersectPlane(plane, new THREE.Vector3());
      const target = vrm && this._ik.getTarget(vrm, chain);
      if (at && target) {
        this._ik.moveTarget(
          vrm,
          chain,
          this._cb.constrainLift?.(chain, at.add(offset)) ?? at,
          target.normal ?? undefined,
        );
      }
      return;
    }
    if (this._pull) {
      const at = this._setRay(p).ray.intersectPlane(
        this._pull.plane,
        new THREE.Vector3(),
      );
      if (at) this._cb.onGrabPull(this._pull.side, at);
      return;
    }
    if (!this._drag) return;
    const first = !this._pending;
    this._pending = { clientX: p.clientX, clientY: p.clientY };
    if (first) requestAnimationFrame(() => this._follow()); // 重い判定なので、画面の更新ごとに1回だけ
  }

  /** 押している位置へ、目標点を追随させる */
  _follow() {
    const p = this._pending;
    this._pending = null;
    const vrm = this._cb.getVrm();
    if (!p || !this._drag || !vrm) return;
    const { chain } = this._drag;
    const picked = this._pickAt(vrm, chain, p);
    if (picked) {
      this._ik.moveTarget(
        vrm,
        chain,
        picked.point.clone().addScaledVector(picked.normal, SURFACE_OFFSET),
        picked.normal,
      );
      this._ik.preferArm(vrm, chain);
      this._drag.offset.set(0, 0, 0);
    }
    // 表面や床に当たらない所(何もない所)では、動かさない。最後に当たった所のまま
  }

  _onUp() {
    if (this._lift) {
      const { chain } = this._lift;
      this._lift = null;
      this._scene.controls.enabled = true;
      const vrm = this._cb.getVrm();
      if (vrm) {
        this._ik.endFollow(vrm, chain);
        this._ik.setActiveVrm(vrm);
      }
      return;
    }
    if (this._pull) {
      this._pull = null;
      this._scene.controls.enabled = true;
      return;
    }
    if (!this._drag) return;
    if (this._pending) this._follow(); // 離す直前の位置まで反映する
    const { chain } = this._drag;
    this._drag = null;
    this._scene.controls.enabled = true;
    const vrm = this._cb.getVrm();
    if (vrm) this._ik.endFollow(vrm, chain); // 手の点を取り直し、手のひらの回転を選ぶ
    if (this._placing) this.cancelPlacing(); // 置き終わり(場所の指定を抜ける)
    this._ik.setActiveVrm(this._cb.getVrm()); // UI などへ変更を知らせる
  }

  /** ray が当たる表面(動かしている腕自身は除く)と床のうち、いちばん手前。{ point, normal } か null */
  _pickAt(vrm, chain, p) {
    const ray = this._setRay(p);
    // 動かしている腕(上腕から指先まで)は、位置ではなくメッシュで見分けて無視する
    // (手は表面に接しているので、位置で除くと、手の下の体の表面まで除いてしまう)
    let rejected = false;
    const reject = (_pt, hit) => {
      const own = isArmHit(vrm, chain, hit);
      if (own) rejected = true;
      return own;
    };
    let best = this._cb.pickPoint(ray, reject);
    const ground = ray.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
      new THREE.Vector3(),
    );
    const bestDist = best ? best.point.distanceTo(ray.ray.origin) : Infinity;
    // 自分の腕・脚をすり抜けた視線が、遠い地面に当たるときは、置かない(目標が遠くへ飛ぶ)
    // (ほぼ水平の視線が、何十 m も先の地面に当たる場合も同じ)
    const away = ground
      ? Math.hypot(
        ground.x - vrm.scene.position.x,
        ground.z - vrm.scene.position.z,
      )
      : 0;
    if (
      ground && ground.distanceTo(ray.ray.origin) < bestDist &&
      !(away > (rejected ? FAR_GROUND : FAR_ANYWAY))
    ) {
      best = { point: ground, normal: new THREE.Vector3(0, 1, 0) };
    }
    return best;
  }

  /** 押した場所から、目標点を決める。表面や床に当たらなければ null(何もない所には置かない) */
  _placementPoint(vrm, chain, p) {
    const best = this._pickAt(vrm, chain, p);
    if (best) {
      return {
        point: best.point.clone().addScaledVector(best.normal, SURFACE_OFFSET),
        normal: best.normal,
      };
    }
    return null;
  }
}

const _tmp = new THREE.Vector3();
/** 自分の腕・脚の向こうの地面が、モデルからこれ(m)より遠いときは、目標にしない */
const FAR_GROUND = 2.5;
/** どの視線でも、地面がこれ(m)より遠いときは、目標にしない */
const FAR_ANYWAY = 5;
