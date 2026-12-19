/**
 * app.js - エントリーポイント・各モジュールの初期化と統合
 */
import * as THREE from "three";
import { SceneManager } from "./scene.js";
import { renderTransformControls, SceneObjects } from "./scene-objects.js";
import { VrmLoader } from "./vrm-loader.js";
import { BONE_LABELS, UIManager } from "./ui.js";
import { BoneController } from "./bone-control.js";
import { BoneSphere } from "./bone-sphere.js";
import { randomizeBones } from "./bone-random.js";
import { Exporter } from "./exporter.js";
import {
  ALL_BONE_NAMES,
  CHILD_MAP,
  findAnyChildBoneName,
  getDescendantBoneNames,
  getMirrorBoneName,
  PARENT_MAP,
} from "./bone-hierarchy.js";
import { LightPanel } from "./light-panel.js";
import { LightGizmo } from "./light-gizmo.js";
import { IkManager, isArmHit, isEyeMesh, raycastFillingEyes } from "./ik.js";
import { longAxis, reachArm, slotOf, SpringGrab } from "./spring-grab.js";
import { IkInput } from "./ik-input.js";
import {
  applyMaterialsSnapshot,
  getMaterialsSnapshot,
  MaterialPanel,
} from "./material-panel.js";

import { isCompleteGlb, ModelPicker } from "./model-picker.js";

import { tr } from "./i18n.js";
// 起動時・「VRM読込」で開くモデル選択モーダルが読む一覧(vrm/list.txt)のURL。
// 一覧が無い(404)ときはモーダルを出さず、従来どおりファイル選択ダイアログを開く。
// 場所は言語ごとのHTML(<body data-vrm-list>)で指定する(ページの置き場所に依存するため)
const MODEL_LIST_URL = document.body.dataset.vrmList || "../vrm/list.txt";
// 半身・全身撮影ボタンで保存する画像のサイズ(px)。VRoid Hub の 300x400 の2倍(3:4)
const FRAME_CAPTURE_WIDTH = 600;
const FRAME_CAPTURE_HEIGHT = 800;
// 揺れ物の重力の既定値(scene.js の DEFAULT_GRAVITY と同じ値。リセットボタンで戻す先)
const DEFAULT_PHYSICS_GRAVITY = 0.5;
// ランダムポーズの直後に揺れ物を落ち着かせる時間(秒)と、それが不要なボーン
// 目線ビューで、カメラから注視点までの距離(m)。カメラを回すときの回転の半径になる
const EYE_VIEW_DISTANCE = 0.5;
// 目線ビューのカメラを、目の中心から前へずらす距離(m)。顔の表面より前に出す
const EYE_VIEW_ADVANCE = 0.04;
const RANDOM_SETTLE_SECONDS = 4;
const RANDOM_NO_SETTLE_RE = /Thumb|Index|Middle|Ring|Little|Eye$|^jaw$/;
// 風の揺らぎの既定値(scene.js の DEFAULT_GUST と同じ値。風のリセットで戻す先)
const DEFAULT_WIND_GUST = 0.5;
// 背景に使える画像/動画の拡張子(MIMEタイプが取れない場合の判定用)
const BACKGROUND_EXTENSIONS =
  /\.(png|jpe?g|gif|webp|avif|bmp|mp4|webm|mov|m4v|ogv)$/i;
// ランダムポーズ再生機能が読み込む一覧ファイルのURL。
// list.txt に書かれた相対パス(サブディレクトリ配下を含む)の *.fbx / *.glb / *.vrma を
// ランダムに再生し続ける。各行はこのファイルからの相対パス。
// list.txt は `deno run --allow-read --allow-write scripts/generate-animation-list.ts` で生成する。
// デプロイ先によって animations/ の場所が変わる場合は、各HTMLの data-animation-list を書き換える。
// ランダム再生リストの場所は言語ごとのHTML(<body data-animation-list>)で指定する(ページの置き場所に依存するため)
const ANIMATION_LIST_URL = document.body.dataset.animationList ||
  "../animations/list.txt";
// FBX の埋め込みテクスチャの代わりに読ませる 1x1 の透明画像
const TRANSPARENT_PIXEL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
// 読み込める拡張子(ポーズ読込・ランダムポーズ再生で共通)
const POSE_FILE_EXTENSIONS = ["glb", "fbx", "vrma"];
// ランダム再生中に読み込みに失敗したファイルを飛ばして次を試す回数の上限(連続失敗でこれを超えたら停止する)
const RANDOM_ANIMATION_MAX_CONSECUTIVE_FAILURES = 5;
// 1本再生し終えてから次のランダムな1本へ切り替えるまでの、ポーズを
// 滑らかに繋ぐトランジションの時間(秒)。0にすると即座に切り替わる(トランジション無し)。
const RANDOM_ANIMATION_TRANSITION_S = 0.5;

// ファイルを更新しても、ブラウザのタブを再読み込みしない限り古いJSのまま動いてしまう
// (ビルド無しのESモジュール構成のため、キャッシュされやすい)。更新を反映したのに
// 直らないという時、本当に新しいコードが読み込まれているかをここで確認できるようにする。
console.info("[vrm-pose-app] build: 2026-10-18-perf-v1");

/** IK の画面に出す部位 */
const IK_UI_CHAINS = [
  "leftHand",
  "rightHand",
  "leftFoot",
  "rightFoot",
  "body",
];
// 手のひらでは触れない部位(握れない。面の上での回転も決めない)
const NON_PALM_PARTS = ["fingers", "elbow", "forearm"];

// 髪の上に手を置くとき、髪の表面から離す距離(m)
const HAIR_TOP_CLEAR = 0.02;

class App {
  constructor() {
    this._vrm = null;
    this._vrmFilename = "";
    this._models = [];
    this._activeModelId = null;

    // DOM 要素
    this._canvas = document.getElementById("three-canvas");
    this._btnLoadVrm = document.getElementById("btn-load-vrm");
    this._inputVrm = document.getElementById("input-vrm");
    this._loadingOverlay = document.getElementById("loading-overlay");

    this._btnSaveVrma = document.getElementById("btn-save-vrma");
    this._btnSaveProject = document.getElementById("btn-save-project");
    this._btnLoadProject = document.getElementById("btn-load-project");
    this._inputProject = document.getElementById("input-project");
    this._btnLoadPose = document.getElementById("btn-load-pose");
    this._btnToggleAnimation = document.getElementById("btn-toggle-animation");
    this._btnRandomAnimation = document.getElementById("btn-random-animation");
    this._selectRandomAnimation = document.getElementById(
      "select-random-animation",
    );
    this._inputPose = document.getElementById("input-pose");
    this._btnObjectAdd = document.getElementById("btn-object-add");
    this._inputObject = document.getElementById("input-object");
    this._vrmFile = null;
    this._btnScreenshot = document.getElementById("btn-screenshot");
    this._btnCapturePortrait = document.getElementById("btn-capture-portrait");
    this._btnCaptureFullBody = document.getElementById("btn-capture-full-body");
    this._btnResetPose = document.getElementById("btn-reset-pose");
    this._btnCopyPose = document.getElementById("btn-copy-pose");
    this._btnPastePose = document.getElementById("btn-paste-pose");
    this._lightControls = document.getElementById("light-controls");
    this._materialSelect = document.getElementById("material-select");
    this._materialControls = document.getElementById("material-controls");

    // 初期ボーン quaternion / position（リセット用）
    this._initialQuaternions = new Map();
    this._initialPositions = new Map();

    // モジュール初期化
    this._scene = new SceneManager(this._canvas);
    this._loader = new VrmLoader();

    this._ui = new UIManager({
      onBoneSelect: (boneName) => this._onBoneSelectFromList(boneName),
      onSliderChange: (boneName, axis, deg) =>
        this._onSliderChange(boneName, axis, deg),
      onBoneReset: (boneName) => this._onBoneReset(boneName),
      onAxisReset: (boneName, axis) => this._onAxisReset(boneName, axis),
      onMirrorPart: () => this._mirrorSelectedPart(),
      onBonesRandom: (boneNames, options) =>
        this._onBonesRandom(boneNames, options),
      onBonesReset: (boneNames) => this._onBonesReset(boneNames),
      onExpressionChange: (name, weight) =>
        this._onExpressionChange(name, weight),
    });

    // VRM 以外の 3D オブジェクト(GLB / FBX)。操作(拡大率・回転)は「オブジェクト」タブに出す。
    this._objects = new SceneObjects(this._scene, {
      controlsEl: document.getElementById("object-controls"),
      onChange: () => this._syncSelectionUi(),
    });
    this._scene.sceneObjects = this._objects;

    this._boneCtrl = new BoneController(this._canvas, this._scene, {
      // キャンバス上でオブジェクトをクリック/ドラッグした時(選択・移動)
      pickObject: (raycaster) => this._objects.pick(raycaster),
      hasObjectSelection: () => this._objects.selectedId !== null,
      onObjectSelect: (id) => {
        this._objects.select(id);
        if (id) this._showObjectTab(); // 選んだ物の操作は「オブジェクト」タブに出る
      },
      onObjectDrag: (id, dx, dy) => this._objects.translate(id, dx, dy),
      // キャンバス上のギズモ(回転リング・拡大縮小ハンドル)
      hasObjectGizmo: () => this._objects.hasGizmoTarget,
      hitObjectGizmo: (raycaster) => this._objects.hitGizmo(raycaster),
      onObjectGizmoRotate: (axis, angle) =>
        this._objects.rotateAboutCenter(axis, angle),
      onObjectGizmoScale: (scale) => this._objects.setScaleAboutCenter(scale),
      onObjectGizmoEnd: () => this._objects.endGizmo(),
      onBoneSelect: (boneName) => this._onBoneSelectFromCanvas(boneName),
      onBoneChange: (boneName, quaternion) =>
        this._onBoneChange(boneName, quaternion),
      // 右クリック（球内・移動なし）/ 長押しで親ボーンに切り替わった時。
      // 選択リスト・スライダー・操作球を新しい（親）ボーンに同期する。
      // これにより「切り替えた親ボーンより根本側（下側）は固定したまま、
      // それより先（上側）だけを動かす」という操作が可能になる。
      onParentBoneSelect: (boneName) => this._onBoneSelectFromList(boneName),
      // 中心の起点クリックで操作対象トグル（自分 ⇄ 親ボーン）が
      // 切り替わった時。トースト通知でどちらを操作中か知らせる。
      onTargetModeToggle: (mode, effectiveBoneName) =>
        this._onTargetModeToggle(mode, effectiveBoneName),
      // 球にもモデルにも当たらない場所をクリック/タップした時 → 選択解除
      onDeselect: () => this._onDeselect(),
      // 選択中ではないアバターの長押し → そのアバターを選択
      getOtherVrms: () =>
        this._models.filter((m) => m.id !== this._activeModelId).map((m) =>
          m.vrm
        ),
      onModelLongPress: (vrm) => {
        const model = this._models.find((m) => m.vrm === vrm);
        // 長押しは「今見ている視点のまま」編集対象だけを切り替える
        if (model) {
          this._activateModel(model.id, { moveCamera: false });
          this._scene.pulseSelection(model.vrm);
          this._showBoneTab();
        }
      },
    });

    // 可動域球
    this._boneSphere = new BoneSphere(this._scene, (boneName, quaternion) => {
      this._onBoneChange(boneName, quaternion);
    });
    this._scene.boneSphere = this._boneSphere;
    this._boneCtrl.setBoneSphere(this._boneSphere);

    // ライト位置のビューポート上での可視化・ドラッグ編集
    this._lightGizmo = new LightGizmo(this._canvas, this._scene, {
      // ドラッグでライト位置が変わったら、数値スライダー側の表示も合わせて更新する
      onDragEnd: () => this._lightPanel.build(),
      onSelect: (id) => this._lightPanel.highlightLight(id),
    });
    this._scene.lightGizmo = this._lightGizmo;

    // 手を指定した場所に置く(IK)。目標点はモデルごとに持ち、画面上の印(丸)をクリック/ドラッグで指定する
    // 手で、髪・服を掴む、または髪の下に入れて持ち上げる
    this._grab = new SpringGrab(
      (vrm) => this._scene.bodyCapsules(vrm),
      (vrm, chain, out) => this._supporter(vrm, chain, out),
    );
    this._ik = new IkManager(this._scene.scene, {
      getBodySurface: (vrm) => this._scene.getBodySurface(vrm),
      getArmProbe: (vrm, side) =>
        this._grab.get(vrm, side)?.mode === "support"
          ? this._grab.armProbe(vrm, side)
          : null,
      getHandProbe: (vrm, side) =>
        this._grab.get(vrm, side)?.mode === "support"
          ? this._grab.handProbe(vrm, side)
          : null,
      getHandInside: (vrm, side) => this._grab.handInsideDepth(vrm, side),
      getLowestY: (vrm) => this._scene.bodyLowestY(vrm),
      getGroundGroups: (vrm) => this._scene.groundGroups(vrm),
      getOtherVrms: (vrm) =>
        this._models.map((m) => m.vrm).filter((v) => v !== vrm),
      withObjectTest: (fn) => this._objects.withInsideTest(fn),
      // 立ち位置の障害物: 置いた物の箱と、他のモデルの体(腰を中心にした円柱)
      // 他のモデル・置いた物の位置と向き(これが変われば、IK を解き直す)
      getOtherPoses: (vrm) => {
        const poses = [];
        for (const m of this._models) {
          if (m.vrm === vrm) continue;
          const hips = m.vrm.humanoid.getNormalizedBoneNode("hips");
          poses.push([
            ...m.vrm.scene.position.toArray(),
            ...m.vrm.scene.quaternion.toArray(),
            ...(hips
              ? hips.getWorldPosition(new THREE.Vector3()).toArray()
              : []),
          ]);
        }
        for (const root of this._objects.roots()) {
          poses.push([
            ...root.position.toArray(),
            ...root.quaternion.toArray(),
            ...root.scale.toArray(),
          ]);
        }
        return poses;
      },
      // 髪・服を載せている手は、体幹を動かさずに解く
      trunkFixed: (vrm, chain) =>
        this._grab.get(vrm, slotOf(chain))?.mode === "support",
      getObstacles: (vrm) => {
        const grids = this._objects.roots().map((root) =>
          this._objects.spheres.get(root)
        );
        const boxes = grids.map((g) => g.box);
        const cylinders = [];
        for (const m of this._models) {
          if (m.vrm === vrm) continue;
          const hips = m.vrm.humanoid.getNormalizedBoneNode("hips");
          if (!hips) continue;
          const p = hips.getWorldPosition(new THREE.Vector3());
          cylinders.push({ x: p.x, z: p.z, r: 0.25 });
        }
        return { boxes, cylinders, grids };
      },
      // 触れる面のメッシュ(モデルと置いた物)。手の実際のメッシュとの隙間・食い込みを測るのに使う
      getContactMeshes: () => {
        const meshes = [];
        const add = (root) =>
          root.traverse((o) => {
            // 眼球のパーツは、肌の穴の奥にある。手がそこへ入り込まないよう、触れる面に入れない
            if ((o.isMesh || o.isSkinnedMesh) && o.visible && !isEyeMesh(o)) {
              meshes.push(o);
            }
          });
        for (const m of this._models) add(m.vrm.scene);
        for (const root of this._objects.roots()) add(root);
        return meshes;
      },
      onChange: () => this._syncIkUi(),
      // IK で、モデルの位置・向きが変わった(歩く・寝る・向き直るなど): 「オブジェクト」タブの回転・拡大率を合わせる
      onSceneMoved: (vrm) => this._refreshTransformControls(vrm),
    });
    this._scene.ik = this._ik;
    this._ikInput = new IkInput(this._canvas, this._scene, this._ik, {
      getVrm: () => this._vrm,
      pickPoint: (ray, reject) => this._pickSurfacePoint(ray, reject),
      onGrabPick: (chain, ray) => this._grabAt(chain, ray),
      grabHandles: () => this._grab.handles(),
      supporting: (chain) => this._isSupportMarker(chain),
      constrainLift: (chain, point) =>
        this._grab.constrainSupport(this._vrm, chain, point),
      beforePlace: (p) => this._beforePlace(p),
      afterPlace: () => this._afterPlace(),
      keepAsPlaced: () => this._takeKeep(),
      onGrabPull: (side, point) => this._pullGrab(side, point),
      onPlacingChange: () => this._syncIkUi(),
    });

    this._scene.grab = this._grab; // 撮影のときに丸を隠す
    const updateHandles = () => {
      this._grab.updateHandles(this._scene.scene, this._vrm);
      requestAnimationFrame(updateHandles);
    };
    updateHandles();
    // 下に入れている手の指が体にめり込んだら、毎フレーム、少しずつ手の目標を外へずらす
    const relieve = () => {
      this._relieveSupport();
      requestAnimationFrame(relieve);
    };
    relieve();

    // ライト編集パネル(シーン共通。モデルには依存しない)
    this._lightPanel = new LightPanel(this._lightControls, this._scene, {
      onChange: () => {}, // ライトは毎フレーム描画されるので、変更を都度通知する必要はない
      lightGizmo: this._lightGizmo,
      // ビューでのライト位置編集モードのON/OFFに合わせて、ボーン操作と
      // 競合しないようボーンコントローラーを無効化/再有効化する。
      onToggleEditMode: (enabled) => {
        this._boneCtrl.setEnabled(!enabled);
        if (enabled) {
          this._boneCtrl.clearSelection();
          this._boneSphere.hide();
        }
      },
    });
    this._lightPanel.build();

    // マテリアル編集パネル(アクティブなモデルに依存する)
    this._materialPanel = new MaterialPanel(
      this._materialSelect,
      this._materialControls,
      {
        onChange: () => {}, // マテリアルも同様、変更は次の描画フレームに自動反映される
      },
    );

    // 同梱モデルの選択モーダル(一覧が読めたときだけ使う)
    this._modelPicker = new ModelPicker({
      listUrl: MODEL_LIST_URL,
      onLoad: (entry) => this._loadVrmFromUrl(entry),
      onChooseDevice: () => this._inputVrm.click(),
    });

    this._bindEvents();
    this._syncSelectionUi();

    // 起動時、まだモデルが無ければ選択モーダルを開く
    this._modelPicker.init().then((count) => {
      if (count > 0 && !this._models.length) this._modelPicker.open();
    }).catch((err) => {
      console.info("[vrm-pose-app] " + (err?.message ?? err));
    });
  }

  // =========================================================
  // VRM 読込
  // =========================================================

  /** モデル選択モーダルを開く。同梱モデルの一覧が無いときは、ファイル選択ダイアログを開く。 */
  _openVrmSource() {
    if (!this._modelPicker.open()) this._inputVrm.click();
  }

  _bindEvents() {
    // 右パネルのタブ切替（ボーン / 表情 / 背景）
    const tabDefs = [
      { radio: "tab-model", panel: "panel-tab-model" },
      { radio: "tab-object", panel: "panel-tab-object", selection: true },
      { radio: "tab-bone", panel: "panel-tab-bone", selection: true },
      { radio: "tab-expression", panel: "panel-tab-expression" },
      { radio: "tab-material", panel: "panel-tab-material" },
      { radio: "tab-collision", panel: "panel-tab-collision" },
      { radio: "tab-scene", panel: "panel-tab-scene" },
    ];
    for (const { radio, panel, selection } of tabDefs) {
      document.getElementById(radio)?.addEventListener("change", () => {
        this._syncModelGizmo(radio);
        // 選択行(◀ ▶ と削除)は、選んだものを操作するタブ(オブジェクト・ボーン)だけに出す
        document.getElementById("selection-bar")?.classList.toggle(
          "d-none",
          !selection,
        );
        for (const { panel: p } of tabDefs) {
          const el = document.getElementById(p);
          if (el) {
            el.classList.toggle("d-none", p !== panel);
            el.classList.toggle("d-flex", p === panel);
          }
        }
      });
    }

    // 選択行(◀ ▶ で前後のモデル・オブジェクトを選ぶ / 削除)
    document.getElementById("selection-prev")?.addEventListener(
      "click",
      () => this._stepSelection(-1),
    );
    document.getElementById("selection-next")?.addEventListener(
      "click",
      () => this._stepSelection(1),
    );
    document.getElementById("selection-remove")?.addEventListener(
      "click",
      () => this._onSelectionDelete(),
    );
    document.getElementById("selection-face")?.addEventListener(
      "click",
      () => this._locateSelection(),
    );

    // ライト/ダークの切り替え(ヘッダーのボタン)に合わせて、背景色の既定値を切り替える
    this._applyThemeToScene();
    new MutationObserver(() => this._applyThemeToScene())
      .observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-bs-theme"],
      });

    // 背景色
    document.getElementById("bg-color")?.addEventListener("input", (e) => {
      this._scene.setBackgroundColor(e.target.value);
    });

    document.getElementById("btn-reset-bg-color")?.addEventListener(
      "click",
      () => {
        const color = this._scene.resetBackgroundColor();
        const input = document.getElementById("bg-color");
        if (input) input.value = color;
      },
    );

    // 背景画像
    document.getElementById("bg-image")?.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (file) this._setBackgroundFromFile(file);
    });
    document.getElementById("btn-clear-bg-image")?.addEventListener(
      "click",
      () => {
        this._scene.clearBackgroundImage();
        const colorInput = document.getElementById("bg-image");
        if (colorInput) colorInput.value = "";
      },
    );

    // 床グリッド表示切替
    document.getElementById("toggle-grid")?.addEventListener("change", (e) => {
      this._scene.setGridVisible(e.target.checked);
    });

    // 揺れ物(髪・服)の物理: ON/OFF、重力の強さ、今のポーズで落ち着かせる
    document.getElementById("toggle-physics")?.addEventListener(
      "change",
      (e) => this._scene.setPhysics({ enabled: e.target.checked }),
    );
    document.getElementById("physics-gravity")?.addEventListener(
      "input",
      (e) => {
        this._scene.setPhysics({ gravity: Number(e.target.value) });
        this._syncPhysicsUi();
      },
    );
    document.getElementById("btn-reset-gravity")?.addEventListener(
      "click",
      () => {
        this._scene.setPhysics({ gravity: DEFAULT_PHYSICS_GRAVITY });
        this._syncPhysicsUi();
      },
    );
    for (const chain of IK_UI_CHAINS) {
      document.getElementById(`ik-${chain}`)?.addEventListener(
        "change",
        (e) => {
          if (!this._vrm) return;
          const rc = this._ikRoute(chain);
          if (!e.target.checked) {
            this._ik.setEnabled(this._vrm, rc, false);
            if (this._ikInput.placing === rc) this._ikInput.cancelPlacing();
          } else if (this._ik.getTarget(this._vrm, rc)) {
            this._ik.setEnabled(this._vrm, rc, true);
          } else {
            this._ikInput.beginPlacing(rc, chain === "body"); // まだ場所が無いので、まず指定してもらう
          }
          this._syncIkUi();
        },
      );
      document.getElementById(`ik-part-${chain}`)?.addEventListener(
        "change",
        (e) => {
          if (!this._vrm) return;
          if (chain === "body") this._ik.clearBodyRoute(this._vrm);
          this._ik.setPart(this._vrm, chain, e.target.value);
          this._syncIkUi(); // 指の選択欄の表示を合わせる
        },
      );
      document.getElementById(`ik-fingers-${chain}`)?.addEventListener(
        "change",
        (e) => {
          if (!this._vrm) return;
          const keys = [
            ...document.querySelectorAll(
              `#ik-fingers-${chain} input[data-finger]:checked`,
            ),
          ].map((el) => el.dataset.finger);
          if (!keys.length) {
            e.target.checked = true; // 触れる指は、最低 1 本
            return;
          }
          this._ik.setFingers(this._vrm, chain, keys);
        },
      );
      document.getElementById("ik-fix-trunk")?.addEventListener(
        "change",
        (e) => {
          this._ik.fixTrunk = e.target.checked;
        },
      );
      document.getElementById(`ik-roll-${chain}`)?.addEventListener(
        "input",
        (e) => {
          if (this._vrm) {
            this._ik.setRoll(
              this._vrm,
              chain,
              Number(e.target.value) * Math.PI / 180,
            );
          }
        },
      );
      document.getElementById(`ik-grip-${chain}`)?.addEventListener(
        "input",
        (e) => {
          if (this._vrm) {
            this._ik.setGrip(this._vrm, chain, Number(e.target.value) / 100);
          }
        },
      );
      document.getElementById(`ik-grip-fingers-${chain}`)?.addEventListener(
        "change",
        (e) => {
          if (!this._vrm) return;
          const keys = [
            ...document.querySelectorAll(
              `#ik-grip-fingers-${chain} input[data-grip-finger]:checked`,
            ),
          ].map((el) => el.dataset.gripFinger);
          if (!keys.length) {
            e.target.checked = true; // 握る指は、最低 1 本
            return;
          }
          this._ik.setGripFingers(this._vrm, chain, keys);
        },
      );
      document.getElementById(`ik-grip-spread-${chain}`)?.addEventListener(
        "input",
        (e) => {
          if (this._vrm) {
            this._ik.setGripSpread(
              this._vrm,
              chain,
              Number(e.target.value) / 100,
            );
          }
        },
      );
      document.querySelector(`[data-ik-grip-auto="${chain}"]`)
        ?.addEventListener("click", () => {
          if (this._vrm) this._ik.autoGrip(this._vrm, chain);
        });
      document.querySelector(`[data-grab="${chain}"]`)?.addEventListener(
        "click",
        () => this._toggleGrab(chain),
      );
      document.querySelector(`[data-support="${chain}"]`)?.addEventListener(
        "click",
        () => this._toggleSupport(chain),
      );
      document.querySelector(`[data-ik-pick-from="${chain}"]`)
        ?.addEventListener("click", () => {
          if (!this._vrm) return;
          if (this._ikInput.pickingFrom === chain) {
            this._ikInput.cancelPickingFrom();
          } else this._ikInput.beginPickingFrom(chain);
        });
      document.querySelector(`[data-ik-place="${chain}"]`)?.addEventListener(
        "click",
        () => {
          if (!this._vrm) return;
          // 指定している途中でもう一度押すと、指定をやめる
          const rc = this._ikRoute(chain);
          if (this._ikInput.placing === rc) this._ikInput.cancelPlacing();
          else this._ikInput.beginPlacing(rc, chain === "body");
        },
      );
    }
    document.getElementById("ik-walk")?.addEventListener(
      "change",
      (e) => (this._ik.walk = e.target.checked),
    );
    document.getElementById("collision-ground")?.addEventListener(
      "change",
      (e) => this._scene.setGroundContact(e.target.checked),
    );
    document.getElementById("physics-collision")?.addEventListener(
      "input",
      (e) => {
        this._scene.setPhysics({ collision: Number(e.target.value) });
        this._syncPhysicsUi();
      },
    );
    document.getElementById("physics-hair-collision")?.addEventListener(
      "input",
      (e) => {
        this._scene.setPhysics({ hairCollision: Number(e.target.value) });
        this._syncPhysicsUi();
      },
    );
    for (const part of ["hair", "skirt", "other"]) {
      document.getElementById(`physics-strict-${part}`)?.addEventListener(
        "change",
        (e) => {
          this._scene.setPhysics({ strict: { [part]: e.target.checked } });
          this._syncPhysicsUi();
        },
      );
    }
    document.getElementById("btn-settle-physics")?.addEventListener(
      "click",
      () => this._scene.settlePhysics(),
    );
    // 風: 左右・上下・前後の強さと、強弱の揺らぎ
    for (const axis of ["x", "y", "z"]) {
      document.getElementById(`wind-${axis}`)?.addEventListener(
        "input",
        (e) => {
          this._scene.setPhysics({ wind: { [axis]: Number(e.target.value) } });
          this._syncPhysicsUi();
        },
      );
    }
    document.getElementById("wind-gust")?.addEventListener("input", (e) => {
      this._scene.setPhysics({ gust: Number(e.target.value) });
      this._syncPhysicsUi();
    });
    document.getElementById("btn-reset-wind")?.addEventListener("click", () => {
      this._scene.setPhysics({
        wind: { x: 0, y: 0, z: 0 },
        gust: DEFAULT_WIND_GUST,
      });
      this._syncPhysicsUi();
    });
    this._syncPhysicsUi();

    // 表情リセット
    document.getElementById("btn-reset-expressions")?.addEventListener(
      "click",
      () => {
        this._resetExpressions();
      },
    );

    // 表情ランダム化
    document.getElementById("btn-random-expressions")?.addEventListener(
      "click",
      () => this._randomizeExpressions(),
    );

    // 操作方式トグル（球 / ギズモ）
    const manipSphereRadio = document.getElementById("manip-mode-sphere");
    const manipGizmoRadio = document.getElementById("manip-mode-gizmo");
    manipSphereRadio?.addEventListener("change", () => {
      if (manipSphereRadio.checked) {
        this._boneSphere.setManipulationMode("sphere");
      }
    });
    manipGizmoRadio?.addEventListener("change", () => {
      if (manipGizmoRadio.checked) {
        this._boneSphere.setManipulationMode("gizmo");
      }
    });

    // 可動域の外を赤く表示（既定オフ）
    const showLimits = document.getElementById("bone-show-limits");
    showLimits?.addEventListener("change", () => {
      this._boneSphere.setShowLimits(showLimits.checked);
    });

    // VRM 読込
    this._btnLoadVrm.addEventListener("click", () => this._openVrmSource());
    document.getElementById("btn-model-add")?.addEventListener(
      "click",
      () => this._openVrmSource(),
    );
    this._inputVrm.addEventListener("change", async (e) => {
      const files = [...e.target.files];
      for (const file of files) await this._loadVrm(file);
      e.target.value = ""; // 同じファイルを再選択できるようにリセット
    });

    // ポーズ読込(GLB / FBX / VRMA を拡張子で判別)と自己完結プロジェクトの保存・読込
    this._btnToggleAnimation?.addEventListener(
      "click",
      () => this._toggleAnimation(),
    );
    this._btnRandomAnimation?.addEventListener(
      "click",
      () => this._toggleRandomAnimation(),
    );

    this._btnLoadPose.addEventListener("click", () => this._inputPose.click());
    this._inputPose.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (file) await this._loadAnyModelFile(file);
      e.target.value = "";
    });

    // オブジェクトとして追加(アニメーションかどうかの自動判定をせず、必ずオブジェクトにする)
    this._btnObjectAdd?.addEventListener(
      "click",
      () => this._inputObject.click(),
    );
    this._inputObject?.addEventListener("change", async (e) => {
      for (const file of [...e.target.files]) {
        await this._addObjectFromFile(file);
      }
      e.target.value = "";
    });

    this._btnSaveVrma.addEventListener("click", () => {
      if (!this._vrm) return;
      const name = this._vrmFilename.replace(/\.vrm$/i, "") || "pose";
      Exporter.saveVrma(
        this._vrm,
        `${name}_pose.vrma`,
        this._getExpressionNames(this._vrm),
        this._getPlayingClip(),
      );
      this._showToast(tr("app.001"), "success");
    });
    this._btnCopyPose.addEventListener("click", async () => {
      if (!this._vrm) return;
      try {
        await Exporter.copyVrmaToClipboard(
          this._vrm,
          this._getExpressionNames(this._vrm),
          this._getPlayingClip(),
        );
        this._showToast(tr("app.002"), "success");
      } catch (err) {
        this._showToast(err.message || tr("app.003"), "danger");
      }
    });
    this._btnPastePose.addEventListener("click", async () => {
      if (!this._vrm) return;
      try {
        // 静止ポーズも動き(アニメーション)も、VRMAファイルを読み込むのと同じ処理で適用する
        await this._loadPoseFile(await Exporter.pasteVrmaFromClipboard());
      } catch (err) {
        this._showToast(err.message || tr("app.004"), "danger");
      }
    });
    this._btnSaveProject.addEventListener("click", async () => {
      if (!this._vrm || !this._vrmFile) return;
      const name = this._vrmFilename.replace(/\.vrm$/i, "") || "project";
      const scene = {
        background: {
          color: this._scene._bgColor,
          image:
            (this._scene._bgTexture && !this._scene._bgTexture.isVideoTexture)
              ? (this._scene._bgTexture.image?.src ?? null)
              : null,
        },
        gridVisible: this._scene._grid.visible,
        physics: this._scene.getPhysics(),
        groundContact: this._scene.getGroundContact(),
        camera: {
          position: this._scene.camera.position.toArray(),
          quaternion: this._scene.camera.quaternion.toArray(),
          target: this._scene.controls.target.toArray(),
          fov: this._scene.camera.fov,
        },
        lights: this._scene.getLightsData(),
      };
      const project = await Exporter.createProject(
        this._models,
        scene,
        (vrm) => this._getExpressionNames(vrm),
        (vrm) => getMaterialsSnapshot(vrm),
        (vrm) => this._ik.serialize(vrm),
      );
      project.models.forEach((model, i) => {
        model.grabs = this._grab.serialize(this._models[i].vrm);
      });
      project.objects = await this._objects.serialize();
      Exporter._download(
        new Blob([JSON.stringify(project, null, 2)], {
          type: "application/json",
        }),
        `${name}.vrmposer.json`,
      );
      this._showToast(tr("app.005"), "success");
    });
    this._btnLoadProject.addEventListener(
      "click",
      () => this._inputProject.click(),
    );
    this._inputProject.addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      await this._loadProjectFile(file);
      e.target.value = "";
    });
    this._setupDropAndPaste();

    // ランダム再生の対象一覧(select)。選び直すと、そのポーズに切り替える。
    this._selectRandomAnimation.addEventListener(
      "change",
      () => this._onAnimationSelectChanged(),
    );
    this._ensureAnimationList().catch((err) => {
      console.info("[vrm-pose-app] " + (err?.message ?? err));
      this._showAnimationSelectMessage(tr("app.006", ANIMATION_LIST_URL));
    });

    // VRM エクスポート機能は削除済み(ポーズ確認用アプリのため不要)

    // スクリーンショット
    this._btnScreenshot.addEventListener("click", () => {
      if (!this._scene) return;
      const name = this._vrmFilename.replace(/\.vrm$/i, "") || "screenshot";
      const scale =
        Number(document.getElementById("screenshot-scale")?.value) || 1;
      const transparent = !!document.getElementById("screenshot-transparent")
        ?.checked;
      Exporter.saveScreenshot(
        this._scene,
        `${name}${scale > 1 ? `@${scale}x` : ""}${
          transparent ? "-transparent" : ""
        }.png`,
        { scale, transparent },
      );
      this._showToast(tr("app.007"), "success");
    });

    // 半身・全身の撮影(モデル選択画面のサムネイル用)
    this._btnCapturePortrait.addEventListener(
      "click",
      () => this._captureFramed("portrait"),
    );
    this._btnCaptureFullBody.addEventListener(
      "click",
      () => this._captureFramed("fullBody"),
    );

    // ポーズリセット
    this._btnResetPose.addEventListener("click", () => {
      if (!this._vrm) return;
      this._resetPose();
    });

    // カメラビューボタン
    document.getElementById("btn-view-front").addEventListener(
      "click",
      () => this._setCameraView("front"),
    );
    document.getElementById("btn-view-back").addEventListener(
      "click",
      () => this._setCameraView("back"),
    );
    document.getElementById("btn-view-right").addEventListener(
      "click",
      () => this._setCameraView("right"),
    );
    document.getElementById("btn-view-left").addEventListener(
      "click",
      () => this._setCameraView("left"),
    );
    document.getElementById("btn-view-top").addEventListener(
      "click",
      () => this._setCameraView("top"),
    );
    document.getElementById("btn-view-eye").addEventListener(
      "click",
      () => this._setEyeView(),
    );

    // キーボードショートカット
    window.addEventListener("keydown", (e) => this._onKeyDown(e));
  }

  /** プロジェクトファイル(.vrmposer.json)を読み込む。 */
  async _loadProjectFile(file) {
    try {
      const project = JSON.parse(await file.text());
      if (project.format !== "vrm-pose-project" || !project.models?.[0]?.data) {
        throw new Error(tr("app.008"));
      }
      for (const item of this._models) this._ik.forget(item.vrm);
      this._models = [];
      this._scene.setVrms([]);
      for (const model of project.models) {
        const vrm = await this._loader.loadFromFile(
          new File([Exporter.dataUrlToArrayBuffer(model.data)], model.name, {
            type: "model/gltf-binary",
          }),
        );
        this._applyLoadedProject(vrm, model, project.scene);
      }
      this._scene.setVrms(this._models.map((item) => item.vrm));
      this._restorePhysics(project.scene?.physics);
      project.models.forEach((model, i) => {
        const vrm = this._models[i].vrm;
        this._grab.restore(vrm, this._scene.springManager(vrm), model.grabs);
      });
      this._scene.setGroundContact(
        project.scene?.groundContact ?? project.scene?.footGround ?? false, // footGround は途中の版の名前
      );
      this._syncGroundContactUi();
      // 切り替え用アイコン(顔のサムネイル)は保存されていないので、読み込んだ状態から撮り直す
      for (const item of this._models) {
        item.thumbnail = this._scene.captureFaceThumbnail(item.vrm);
      }
      await this._objects.restore(project.objects);
      if (project.scene?.lights) {
        this._scene.loadLightsData(project.scene.lights);
      }
      this._lightPanel.build();
      if (project.scene?.camera) {
        this._scene.camera.position.fromArray(project.scene.camera.position);
        this._scene.camera.quaternion.fromArray(
          project.scene.camera.quaternion,
        );
        this._scene.controls.target.fromArray(project.scene.camera.target);
        this._scene.camera.fov = project.scene.camera.fov;
        this._scene.camera.updateProjectionMatrix();
        this._scene.controls.update();
      }
      this._activateModel(this._models[0].id);
      this._showToast(tr("app.009"), "success");
    } catch (err) {
      this._showToast(err.message || tr("app.010"), "danger");
    }
  }

  /**
   * 同梱モデルを URL から取得して読み込む(モデル選択モーダルから呼ばれる)。
   * @returns {Promise<boolean>} 取得に失敗したら false(モーダルを開き直すため)
   */
  async _loadVrmFromUrl(entry) {
    this._showLoading(true);
    let file;
    try {
      // 途中で切れた応答(キャッシュに残った一部分など)を掴むことがあるので、最後まで読めたか確かめ、だめならキャッシュを使わずに取り直す
      let buffer = null;
      for (let attempt = 0; attempt < 3 && !buffer; attempt++) {
        const res = await fetch(
          entry.vrmUrl,
          attempt === 0 ? undefined : { cache: "reload" },
        );
        if (!res.ok) throw new Error(tr("app.034", entry.fileName));
        const body = await res.arrayBuffer();
        if (isCompleteGlb(body)) buffer = body;
      }
      if (!buffer) throw new Error(tr("app.034", entry.fileName));
      file = new File([buffer], entry.fileName, { type: "model/gltf-binary" });
    } catch (err) {
      this._showLoading(false);
      this._showToast(err.message || tr("app.034", entry.fileName), "danger");
      return false;
    }
    await this._loadVrm(file); // 失敗時のトースト表示・ローディング解除は _loadVrm 側で行う
    return true;
  }

  /**
   * 編集中のモデルを半身 / 全身の構図で撮影し、<モデル名>_portrait.png / _full_body.png として保存する。
   * @param {"portrait"|"fullBody"} mode
   */
  _captureFramed(mode) {
    if (!this._vrm) return;
    const dataUrl = this._scene.captureFramed(
      this._vrm,
      mode,
      FRAME_CAPTURE_WIDTH,
      FRAME_CAPTURE_HEIGHT,
    );
    if (!dataUrl) {
      this._showToast(tr("app.049"), "danger");
      return;
    }
    const name = this._vrmFilename.replace(/\.vrm$/i, "") || "model";
    const filename = `${name}_${
      mode === "portrait" ? "portrait" : "full_body"
    }.png`;
    Exporter.saveImage(dataUrl, filename);
    this._showToast(tr("app.050", filename), "success");
  }

  async _loadVrm(file) {
    this._showLoading(true);
    try {
      const vrm = await this._loader.loadFromFile(file);
      this._placeNewModel(vrm);
      const model = {
        id: "model-" + Date.now() + "-" + this._models.length,
        name: file.name,
        file,
        vrm,
        ...this._captureInitialPose(vrm),
      };
      this._models.push(model);
      this._scene.setVrms(this._models.map((item) => item.vrm));
      model.thumbnail = this._scene.captureFaceThumbnail(vrm);
      this._showBoneTab(); // VRM を読み込んだら、ボーンタブを開く
      this._activateModel(model.id);
      this._showToast(tr("app.011", file.name), "success");
    } catch (err) {
      console.error(err);
      this._showToast(tr("app.012", err.message), "danger");
    } finally {
      this._showLoading(false);
    }
  }

  // =========================================================
  // ドラッグ&ドロップ / ファイルの貼り付け(Ctrl+V)
  // =========================================================

  /** 現在のテーマ(data-bs-theme)を3Dシーンに反映し、背景色の入力欄も合わせる。 */
  _applyThemeToScene() {
    const theme =
      document.documentElement.getAttribute("data-bs-theme") === "light"
        ? "light"
        : "dark";
    const color = this._scene.setTheme(theme);
    const input = document.getElementById("bg-color");
    if (input) input.value = color;
  }

  _setupDropAndPaste() {
    const overlay = document.getElementById("drop-overlay");
    const hasFiles = (e) =>
      [...(e.dataTransfer?.types ?? [])].includes("Files");
    let depth = 0; // 子要素をまたぐたびに dragenter/dragleave が飛ぶので、出入りの回数で数える
    const hide = () => {
      depth = 0;
      overlay?.classList.add("d-none");
    };
    window.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      overlay?.classList.remove("d-none");
    });
    window.addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", (e) => {
      if (!hasFiles(e)) return;
      if (--depth <= 0) hide();
    });
    window.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      hide();
      this._handleIncomingFiles([...e.dataTransfer.files]);
    });

    // ファイルマネージャでコピーしたファイル、または VRMA(JSON) のテキストを Ctrl+V で貼り付ける
    document.addEventListener("paste", (e) => {
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
      ) return;
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) {
        e.preventDefault();
        this._handleIncomingFiles(files);
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text.includes("VRMC_vrm_animation") && this._vrm) {
        e.preventDefault();
        this._loadPoseFile(Exporter.vrmaFileFromText(text));
      }
    });
  }

  /**
   * ドロップ/貼り付けされたファイルを拡張子で振り分ける。
   *  - .vrm : モデルとして追加(複数可)
   *  - .glb / .fbx / .vrma : ポーズ読込(先頭の1つを、現在のモデルに適用)
   *  - .json : プロジェクト(先頭の1つ)
   */
  async _handleIncomingFiles(files) {
    const byExt = (...exts) =>
      files.filter((f) => exts.includes(this._getExtension(f.name)));
    const vrmFiles = byExt("vrm");
    const poseFiles = byExt(...POSE_FILE_EXTENSIONS);
    const projectFiles = byExt("json");
    const backgroundFiles = files.filter((f) => this._isBackgroundMedia(f));
    if (
      !vrmFiles.length && !poseFiles.length && !projectFiles.length &&
      !backgroundFiles.length
    ) {
      this._showToast(tr("app.013"), "danger");
      return;
    }
    if (projectFiles.length) {
      await this._loadProjectFile(projectFiles[0]);
      return;
    }
    for (const file of vrmFiles) await this._loadVrm(file);
    if (backgroundFiles.length) {
      await this._setBackgroundFromFile(backgroundFiles[0]); // 貼り付け/ドロップした画像・動画は背景にする
    }
    if (poseFiles.length) {
      // オブジェクトはすべて追加し、アニメーション(ポーズ)は最初の1つだけ適用する
      let applied = null;
      let skipped = false;
      for (const file of poseFiles) {
        const kind = await this._loadAnyModelFile(file, {
          animationAllowed: !applied,
        });
        if (kind === "animation") applied = file.name;
        else if (kind === "skipped") skipped = true;
      }
      if (skipped && applied) {
        this._showToast(tr("app.015", applied), "secondary");
      }
    }
  }

  /** 「掴む」ボタン。掴んでいれば離し、そうでなければ、掴むものをクリックで選ぶ状態にする。 */
  _toggleGrab(chain) {
    const vrm = this._vrm;
    if (!vrm) return;
    const side = chain.startsWith("left") ? "left" : "right";
    const held = this._grab.get(vrm, side);
    if (held && held.mode !== "support") {
      this._grab.release(vrm, side);
    } else if (this._ikInput.grabbing === chain) {
      this._ikInput.cancelGrabbing();
    } else {
      this._ikInput.beginGrabbing(chain);
    }
    this._syncGrabUi();
  }

  /** 「下に入れる」ボタン。入れていれば戻し、そうでなければ、目標点の周りの髪・服を、その面の外側へ載せる */
  _toggleSupport(chain) {
    const vrm = this._vrm;
    if (!vrm) return;
    const slot = slotOf(chain);
    if (this._grab.get(vrm, slot)?.mode === "support") {
      this._grab.release(vrm, slot);
      this._syncGrabUi();
      return;
    }
    const target = this._ik.getTarget(vrm, chain);
    if (!target?.enabled) {
      this._showToast(tr("support.001"), "danger");
      return;
    }
    if (!this._scene.getPhysics().enabled) {
      this._showToast(tr("grab.001"), "danger");
      return;
    }
    const count = this._grab.support(
      vrm,
      this._scene.springManager(vrm),
      chain,
      {
        point: target.position,
        normal: target.normal?.clone() ?? new THREE.Vector3(0, 1, 0),
      },
    );
    if (!count) this._showToast(tr("support.002"), "danger");
    this._syncGrabUi();
  }

  /** この目標点(丸)は、髪・服を載せている手のものか */
  _isSupportMarker(chain) {
    const vrm = this._vrm;
    return !!vrm && this._grab.get(vrm, slotOf(chain))?.mode === "support";
  }

  /** 髪・服を載せている手の位置(手の IK の目標点)。無ければ null */
  _supporter(vrm, chain, out) {
    const target = this._ik.getTarget(vrm, chain);
    return target?.enabled ? out.copy(target.position) : null;
  }

  /** レイが当たる、いちばん手前の面(動かす腕自身は除く)。{ hit, model } か null(model が無ければ置いた物) */
  _raycastGrab(vrm, chain, ray) {
    let best = null;
    const consider = (roots, model) => {
      const hit = ray.intersectObjects(roots, true).find((h) =>
        h.object.isMesh && h.object.visible && !isArmHit(vrm, chain, h)
      );
      if (hit && (!best || hit.distance < best.hit.distance)) {
        best = { hit, model };
      }
    };
    for (const model of this._models) consider([model.vrm.scene], model);
    consider(this._objects.roots(), null);
    return best;
  }

  /**
   * クリックした所か、そのすぐ周り(数ピクセル)にある揺れ物。髪の毛先などは細くて、正確には押せないので。
   * 手前の面より奥(3cm 超)にあるものは選ばない。
   */
  _pickSpringNear(vrm, chain, ray, front) {
    const camera = this._scene.camera;
    const pixel = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) /
      camera.zoom / this._canvas.clientHeight;
    const right = new THREE.Vector3().setFromMatrixColumn(
      camera.matrixWorld,
      0,
    );
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    const probe = new THREE.Raycaster();
    for (const radius of [0, 4, 9]) {
      for (let i = 0; i < (radius ? 8 : 1); i++) {
        const angle = i * Math.PI / 4;
        probe.set(
          ray.ray.origin,
          ray.ray.direction.clone()
            .addScaledVector(right, Math.cos(angle) * radius * pixel)
            .addScaledVector(up, Math.sin(angle) * radius * pixel)
            .normalize(),
        );
        const found = this._raycastGrab(vrm, chain, probe);
        if (!found?.model || found.hit.distance > front + 0.03) continue;
        const manager = this._scene.springManager(found.model.vrm);
        const picked = this._grab.pick(manager, found.hit);
        if (picked) return { ...found, manager, picked };
      }
    }
    return null;
  }

  /** クリックしたものを掴む。何にも当たらなければ false */
  _grabAt(chain, ray) {
    const vrm = this._vrm;
    const found = vrm && this._raycastGrab(vrm, chain, ray);
    if (!found) return false;
    const side = chain.startsWith("left") ? "left" : "right";
    const spring = this._pickSpringNear(vrm, chain, ray, found.hit.distance);
    const { hit, model } = spring ?? found;
    const { manager, picked } = spring ?? {};
    if (picked && model.vrm !== vrm) {
      this._showToast(tr("grab.003"), "danger");
      return true;
    }
    if (picked && !this._scene.getPhysics().enabled) {
      this._showToast(tr("grab.001"), "danger");
      return true;
    }
    let surface = null;
    if (!picked) {
      const normal = hit.face
        ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld)
        : new THREE.Vector3(0, 1, 0);
      if (normal.dot(ray.ray.direction) > 0) normal.negate();
      surface = { normal, axis: longAxis(hit) };
    }
    this._grab.release(vrm, side);
    // この手の IK は外す(腕を取り合わないように)
    this._ik.remove(vrm, chain);
    // 届かなければ、腕の姿勢を元に戻す
    const arm = ["UpperArm", "LowerArm", "Hand"].map((n) =>
      vrm.humanoid.getNormalizedBoneNode(`${side}${n}`)
    );
    const before = arm.map((n) => n.quaternion.clone());
    const gap = reachArm(vrm, side, hit.point, surface);
    if (gap > 0.07 * vrm.scene.scale.x) {
      arm.forEach((n, i) => n.quaternion.copy(before[i]));
      this._showToast(tr("grab.002"), "danger");
    } else {
      if (picked) this._grab.grab(vrm, manager, side, picked);
      else this._grab.holdSurface(vrm, side);
      this._grab.curl(vrm, side, this._ik._initGrip(vrm, chain).joints);
      if (picked && this._grab.slack(vrm, side) < 0.03 * vrm.scene.scale.x) {
        this._showToast(tr("grab.004"), "warning");
      }
    }
    this._syncGrabUi();
    return true;
  }

  /** 掴んでいる手を引く(腕だけが動く) */
  _pullGrab(side, point) {
    const vrm = this._vrm;
    const grab = vrm && this._grab.get(vrm, side);
    if (!grab) return;
    // 肘を振って、腕が肌にめり込まない向きを選ぶ。それでも足りなければ、手の目標を外へずらす
    const cost = this._grab.armProbe(vrm, side);
    const want = point.clone(), out = {};
    let extra = 0;
    for (let i = 0; i < 3; i++) {
      reachArm(vrm, side, this._grab.constrain(vrm, side, want, extra), null, {
        cost,
        swing: grab.swing,
        out,
      });
      grab.swing = out.swing;
      if (!out.push || out.depth < 0.003) break;
      want.add(out.push);
      extra = 0.04;
    }
  }

  _relieveSupport() {
    const vrm = this._vrm;
    if (!vrm) return;
    for (const chain of ["leftHand", "rightHand"]) {
      const push = this._grab.handPush(vrm, slotOf(chain));
      const target = push && this._ik.getTarget(vrm, chain);
      if (!target) continue;
      if (push.length() > 0.01) push.setLength(0.01);
      this._ik.moveTarget(
        vrm,
        chain,
        target.position.clone().add(push),
        target.normal ?? undefined,
      );
    }
  }

  _syncGrabUi() {
    document.querySelectorAll("[data-support]").forEach((btn) => {
      const chain = btn.dataset.support;
      const vrm = this._vrm;
      const on = !!vrm &&
        this._grab.get(vrm, slotOf(chain))?.mode === "support";
      btn.classList.toggle("active", on);
      btn.textContent = on ? btn.dataset.labelOn : btn.dataset.labelOff;
    });
    document.querySelectorAll("[data-grab]").forEach((btn) => {
      const chain = btn.dataset.grab;
      const side = chain.startsWith("left") ? "left" : "right";
      const vrm = this._vrm;
      const held = !!vrm && this._grab.get(vrm, side);
      const on = !!held && held.mode !== "support";
      const picking = this._ikInput?.grabbing === chain;
      btn.classList.toggle("active", on || picking);
      btn.textContent = picking
        ? btn.dataset.labelPicking
        : on
        ? btn.dataset.labelOn
        : btn.dataset.labelOff;
    });
  }

  /** IK のスイッチ・ボタンを、今のモデルの目標点に合わせる。 */
  /** 体の点の欄が、いま実際に使っている鎖(脚の点を選んだときは、足の鎖) */
  _ikRoute(chain) {
    return chain === "body" && this._vrm
      ? this._ik.bodyRoute(this._vrm)
      : chain;
  }

  _syncIkUi() {
    this._syncGrabUi();
    const placing = this._ikInput?.placing ?? null;
    for (const chain of IK_UI_CHAINS) {
      const rc = this._ikRoute(chain);
      const target = this._vrm && this._ik.getTarget(this._vrm, rc);
      const toggle = document.getElementById(`ik-${chain}`);
      // 場所を指定している間は、まだ目標点がなくてもオンに見せる(オフにすると指定をやめられる)
      if (toggle) toggle.checked = !!target?.enabled || placing === rc;
      document.querySelector(`[data-ik-place="${chain}"]`)?.classList.toggle(
        "active",
        placing === rc,
      );
      const part = document.getElementById(`ik-part-${chain}`);
      if (part) {
        const pending = this._ik.getPending(chain); // 置く前に選んだ部位・指
        part.disabled = !this._vrm; // 置く前でも選べる(次に置く目標点に使う)
        part.value = (rc === chain ? target?.part : "pick") ?? pending.part ??
          (chain === "body"
            ? "seat"
            : chain.endsWith("Foot")
            ? "sole"
            : "center");
        document.getElementById(`ik-fingers-row-${chain}`)?.classList.toggle(
          "d-none",
          part.value !== "fingers",
        );
        document.querySelectorAll(`#ik-fingers-${chain} input[data-finger]`)
          .forEach((el) => {
            el.checked = (target?.fingers ?? pending.fingers ?? ["Index"])
              .includes(el.dataset.finger);
          });
      }
      const roll = document.getElementById(`ik-roll-${chain}`);
      if (roll) {
        roll.disabled = !target?.normal; // 面に置いたときだけ、回せる
        roll.value = Math.round(
          ((target?.fingerBase ? target.roll : 0) * 180) / Math.PI,
        ); // 自動で選んだ向きも表示する
      }
      const grip = document.getElementById(`ik-grip-${chain}`);
      if (grip) {
        // 手のひら側(中心・掌底・甲)で触れた手だけ、握れる
        grip.disabled = !target?.normal || NON_PALM_PARTS.includes(target.part);
        grip.value = Math.round(this._ik.getGrip(this._vrm, chain) * 100);
      }
      const setup = this._vrm && this._ik.getGripSetup(this._vrm, chain);
      const gripOff = !target?.normal || NON_PALM_PARTS.includes(target.part);
      document.querySelectorAll(
        `#ik-grip-fingers-${chain} input[data-grip-finger]`,
      )
        .forEach((el) => {
          el.checked = !!setup?.fingers.includes(el.dataset.gripFinger);
          el.disabled = gripOff;
        });
      const spread = document.getElementById(`ik-grip-spread-${chain}`);
      if (spread) {
        spread.disabled = gripOff;
        spread.value = Math.round((setup?.spread ?? 0) * 100);
      }
      const gripAuto = document.querySelector(`[data-ik-grip-auto="${chain}"]`);
      if (gripAuto) {
        gripAuto.disabled = !target?.normal ||
          NON_PALM_PARTS.includes(target.part);
      }
    }
    const picking = this._ikInput?.pickingFrom ?? null;
    document.querySelector('[data-ik-pick-from="body"]')?.classList.toggle(
      "active",
      picking === "body",
    );
    // 選択中・指定中のボタンは、ラベルも「選択中…」「指定中…」に切り替える(元のラベルは覚えておく)
    document.querySelectorAll("[data-label-active]").forEach((btn) => {
      btn.dataset.label ??= btn.textContent;
      const on = btn.dataset.ikPlace
        ? placing === this._ikRoute(btn.dataset.ikPlace)
        : picking === btn.dataset.ikPickFrom;
      btn.textContent = on ? btn.dataset.labelActive : btn.dataset.label;
    });
  }

  /** レイが当たる一番手前の表面の点と向き(オブジェクトとモデルが対象)。IK の目標点の指定に使う。 */
  _pickSurfacePoint(ray, reject = null) {
    // 同じ所をもう一度クリックしたときは、覚えておいた髪の上・下の候補をそのまま使う
    if (this._placeFixed) {
      const fixed = this._placeFixed;
      this._placeFixed = null;
      this._placeHair = true;
      // 髪の上は、髪の表面から手の厚みの分だけ浮かせる(手が髪を押しのけて、肌まで沈まないように)
      const lift = fixed.over ? HAIR_TOP_CLEAR : 0;
      this._placeKeep = !!fixed.over;
      return {
        point: fixed.point.clone().addScaledVector(fixed.normal, lift),
        normal: fixed.normal.clone(),
      };
    }
    let best = this._objects.pickPoint(ray, reject);
    let bestDist = best ? best.point.distanceTo(ray.ray.origin) : Infinity;
    for (const model of this._models) {
      const meshes = [];
      model.vrm.scene.traverse((o) => {
        if (o.isSkinnedMesh) meshes.push(o);
      });
      const hits = raycastFillingEyes(ray, meshes).filter((h) =>
        !reject?.(h.point, h)
      );
      let hit = hits[0];
      if (!hit || hit.distance >= bestDist) continue;
      // 髪・服(揺れもの)に当たったとき: 上(髪の表面)か、下(髪の下の体)かを選べる
      const manager = this._scene.springManager(model.vrm);
      const spring = (h) => !!this._grab.pick(manager, h);
      const surface = (h) => {
        const normal = h.face
          ? h.face.normal.clone().transformDirection(h.object.matrixWorld)
          : new THREE.Vector3(0, 1, 0);
        if (normal.dot(ray.ray.direction) > 0) normal.negate();
        return { point: h.point.clone(), normal };
      };
      this._placeHair = spring(hit);
      // 髪の上と下の両方の候補を覚えておく(手を置くと髪が避けて、同じ所をもう一度クリックしても、髪に当たらなくなる)
      const under = this._placeHair
        ? hits.find((h) => h.distance > hit.distance && !spring(h))
        : null;
      this._placeChoices = this._placeHair
        ? {
          over: { ...surface(hit), over: true },
          under: under ? surface(under) : null,
        }
        : null;
      if (this._placeHair && this._placeUnder) hit = under ?? hit;
      best = surface(hit);
      bestDist = hit.distance;
    }
    return best;
  }

  /** 場所を指定でクリックしたとき: 同じ所を続けてクリックすると、髪の上と下を切り替える */
  _beforePlace(p) {
    const last = this._placeLast;
    const same = last && this._placeChoices &&
      Math.hypot(p.clientX - last.x, p.clientY - last.y) < 12;
    this._placeUnder = same ? !this._placeUnder : false;
    this._placeFixed = same
      ? this._placeChoices[this._placeUnder ? "under" : "over"]
      : null;
    if (!same) this._placeChoices = null;
    this._placeLast = { x: p.clientX, y: p.clientY };
  }

  /** 髪の上に置いたばかりか(一度だけ true)。仕上げで面に寄せないために使う */
  _takeKeep() {
    const keep = !!this._placeKeep;
    this._placeKeep = false;
    return keep;
  }

  _afterPlace() {
    // (上か下かは、見ればわかるので、メッセージは出さない)
  }

  _syncGroundContactUi() {
    const toggle = document.getElementById("collision-ground");
    if (toggle) toggle.checked = this._scene.getGroundContact();
  }

  /** 物理の設定(ON/OFF・重力)を画面の入力欄に反映する。 */
  _syncPhysicsUi() {
    const { enabled, gravity, wind, gust, collision, hairCollision, strict } =
      this
        ._scene
        .getPhysics();
    const toggle = document.getElementById("toggle-physics");
    if (toggle) toggle.checked = enabled;
    for (const part of ["hair", "skirt", "other"]) {
      const check = document.getElementById(`physics-strict-${part}`);
      if (check) check.checked = strict?.[part] ?? false;
    }
    const set = (id, value, digits) => {
      const slider = document.getElementById(id);
      const output = document.getElementById(`${id}-value`);
      if (slider) slider.value = String(value);
      if (output) output.textContent = value.toFixed(digits);
    };
    set("physics-gravity", gravity, 2);
    set("wind-x", wind.x, 1);
    set("wind-y", wind.y, 1);
    set("wind-z", wind.z, 1);
    set("wind-gust", gust, 2);
    set("physics-collision", collision, 2);
    set("physics-hair-collision", hairCollision ?? 0, 2);
  }

  /** プロジェクトに保存された物理の設定を復元する(古いプロジェクトには無いので、その場合は今の設定のまま)。 */
  _restorePhysics(physics) {
    if (!physics) return;
    this._scene.setPhysics({
      enabled: physics.enabled,
      gravity: physics.gravity,
      wind: physics.wind,
      gust: physics.gust,
      collision: physics.collision,
      hairCollision: physics.hairCollision,
      strict: physics.strict,
      hairFit: physics.hairFit, // 古いプロジェクトの名前
    });
    this._syncPhysicsUi();
  }

  /** 背景に使える画像/動画ファイルか(MIMEタイプ優先、無ければ拡張子で判定) */
  _isBackgroundMedia(file) {
    if (/^(image|video)\//.test(file.type)) return true;
    return BACKGROUND_EXTENSIONS.test(file.name);
  }

  /** 画像/動画ファイルを背景に設定する。動画はループ・消音で再生する。 */
  async _setBackgroundFromFile(file) {
    try {
      const isVideo = file.type.startsWith("video/") ||
        /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name);
      if (isVideo) {
        await this._scene.setBackgroundVideo(file);
      } else {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        this._scene.setBackgroundImage(dataUrl);
      }
      const input = document.getElementById("bg-image");
      if (input) input.value = "";
    } catch (err) {
      this._showToast(tr("app.bgFailed"), "danger");
    }
  }

  /** 追加したモデルを、既に表示中のモデルと重ならない右側へ配置する。 */
  _placeNewModel(vrm) {
    if (!this._models.length) return;
    const newBox = new THREE.Box3().setFromObject(vrm.scene);
    const occupied = new THREE.Box3();
    for (const model of this._models) occupied.expandByObject(model.vrm.scene);
    const width = newBox.getSize(new THREE.Vector3()).x;
    const gap = Math.max(width * 0.1, 0.25);
    vrm.scene.position.x += occupied.max.x - newBox.min.x + gap;
  }

  _captureInitialPose(vrm) {
    const initialQuaternions = new Map(), initialPositions = new Map();
    for (const boneName of ALL_BONE_NAMES) {
      const node = vrm.humanoid.getNormalizedBoneNode(boneName);
      if (node) {
        initialQuaternions.set(boneName, node.quaternion.clone());
        initialPositions.set(boneName, node.position.clone());
      }
    }
    return {
      initialQuaternions,
      initialPositions,
      restHipsHeight: this._measureHipsHeight(vrm),
    };
  }

  /** Hipsのワールド高さ(地面からの高さの目安)を測る。アニメーションの身長差補正の基準にする。 */
  _measureHipsHeight(vrm) {
    const hipsNode = vrm.humanoid.getNormalizedBoneNode("hips");
    if (!hipsNode) return null;
    vrm.scene.updateWorldMatrix(true, false);
    hipsNode.updateWorldMatrix(true, false);
    const hipsWorldY = hipsNode.getWorldPosition(new THREE.Vector3()).y;
    const rootWorldY = vrm.scene.getWorldPosition(new THREE.Vector3()).y;
    return Math.abs(hipsWorldY - rootWorldY);
  }

  _activateModel(id, { moveCamera = true } = {}) {
    const model = this._models.find((item) => item.id === id);
    if (!model) return;
    this._clearObjectSelection();
    this._activeModelId = id;
    this._vrm = model.vrm;
    this._vrmFile = model.file;
    this._vrmFilename = model.name;
    this._initialQuaternions = model.initialQuaternions;
    this._initialPositions = model.initialPositions;
    this._scene.focusVrm(model.vrm, { moveCamera });
    this._updateAnimationButton(model);
    this._boneCtrl.setVrm(model.vrm);
    this._boneSphere.setVrm(model.vrm);
    this._boneSphere.hide();
    this._ikInput?.cancelPlacing();
    this._ik?.setActiveVrm(model.vrm);
    this._syncGrabUi();
    this._ui.buildBoneList(model.vrm);
    this._ui.buildExpressionControls(
      this._getExpressionNames(model.vrm),
      this._getCustomExpressionNames(model.vrm),
    );
    this._materialPanel.setVrm(model.vrm);
    this._renderModelList();
    this._setButtonsEnabled(true);
    this._updateAnimationButton(model);
    this._updateRandomAnimationButton(model);
    this._syncAnimationSelect(model);
  }

  /** 選択行(右パネルの先頭)を、今の状態に合わせる。 */
  _renderModelList() {
    this._syncSelectionUi();
  }

  // =========================================================
  // 選択中のモデル・オブジェクト(右パネル「オブジェクト」「ボーン」タブの先頭行)
  // =========================================================

  /** シーンにあるモデルとオブジェクトを、モデル→オブジェクトの順に並べたもの。 */
  _selectionEntries() {
    return [
      ...this._models.map((m) => ({ kind: "model", id: m.id, name: m.name })),
      ...(this._objects?.items ?? []).map((o) => ({
        kind: "object",
        id: o.id,
        name: o.name,
        thumbnail: o.thumbnail,
      })),
    ];
  }

  /** 今選ばれているもの。オブジェクトを選んでいればそれ、でなければ編集中のモデル。 */
  _currentSelection(entries = this._selectionEntries()) {
    const objectId = this._objects?.selectedId;
    if (objectId) {
      return entries.find((e) => e.kind === "object" && e.id === objectId) ??
        null;
    }
    return entries.find((e) =>
      e.kind === "model" && e.id === this._activeModelId
    ) ?? null;
  }

  /** 「オブジェクト」タブを開いていて、モデルを選んでいるときだけ、モデルに回転・拡大縮小のギズモを出す。 */
  /** 選んでいるモデルの回転・拡大率の表示を、今のモデルの値に合わせる(操作中のスライダーがあれば触らない。間引く) */
  _refreshTransformControls(vrm) {
    if (vrm !== this._vrm || this._currentSelection()?.kind !== "model") return;
    const el = document.getElementById("object-controls");
    if (!el || el.contains(document.activeElement)) return;
    const now = performance.now();
    if (now - (this._transformRefreshAt ?? 0) < 100) {
      clearTimeout(this._transformRefreshTimer);
      this._transformRefreshTimer = setTimeout(
        () => this._refreshTransformControls(vrm),
        120,
      );
      return;
    }
    this._transformRefreshAt = now;
    renderTransformControls(el, vrm.scene);
  }

  /** 「オブジェクト」タブを開いていて、モデルを選んでいるときだけ、モデルに回転・拡大縮小のギズモを出す。 */
  _syncModelGizmo(radio = null) {
    if (!this._objects) return;
    const onObjectTab = radio
      ? radio === "tab-object"
      : document.getElementById("tab-object")?.checked;
    const current = this._currentSelection();
    const model = onObjectTab && current?.kind === "model"
      ? this._models.find((m) => m.id === current.id)
      : null;
    this._objects.setModelGizmo(model?.vrm.scene ?? null);
  }

  _syncSelectionUi() {
    const face = document.getElementById("selection-face");
    if (!face || !this._objects) return;
    const entries = this._selectionEntries();
    const current = this._currentSelection(entries);
    const index = current ? entries.indexOf(current) : -1;

    document.getElementById("selection-label").textContent = current
      ? tr("sel.002")
      : tr("sel.001");
    // 顔アイコン。モデルは顔、オブジェクトは全体のサムネイル(撮れなければ箱のアイコン)。名前はホバー(title)で出す。
    const model = current?.kind === "model"
      ? this._models.find((m) => m.id === current.id)
      : null;
    const thumbnail = (model ? model.thumbnail : current?.thumbnail) ?? "";
    face.style.backgroundImage = thumbnail ? `url(${thumbnail})` : "";
    face.innerHTML = thumbnail
      ? ""
      : `<svg width="1em" height="1em" fill="currentColor" aria-hidden="true"><use href="/vrm-pose-maker/icons.svg#${
        current?.kind === "object" ? "box" : "person-circle"
      }"/></svg>`;
    face.title = current?.name ?? "";
    face.setAttribute("aria-label", current?.name ?? tr("sel.001"));
    face.disabled = !current;
    document.getElementById("selection-count").textContent = current
      ? `${index + 1}/${entries.length}`
      : "";
    for (const id of ["selection-prev", "selection-next"]) {
      document.getElementById(id).disabled = entries.length < 2;
    }
    document.getElementById("selection-remove").disabled = !current;
    this._disarmDelete();
    this._syncModelGizmo();
    // 「オブジェクト」タブ: モデルでもオブジェクトでも、拡大率・回転の操作を出す
    if (model) {
      renderTransformControls(
        document.getElementById("object-controls"),
        model.vrm.scene,
      );
    } else if (!current) {
      document.getElementById("object-controls")?.replaceChildren();
    }
    // 「ボーン」タブ: ボーンの操作はモデルのときだけ。オブジェクトを選んでいるときは案内を出す
    const showObject = current?.kind === "object";
    for (
      const [id, visible] of [
        ["bone-body", !showObject],
        ["bone-hint", showObject],
      ]
    ) {
      const el = document.getElementById(id);
      el?.classList.toggle("d-none", !visible);
      el?.classList.toggle("d-flex", visible && id === "bone-body");
    }
  }

  /** 顔アイコンを押したとき: 選んでいるものがどこにあるかを示す(モデルは点滅、オブジェクトは注視)。 */
  _locateSelection() {
    const current = this._currentSelection();
    if (!current) return;
    if (current.kind === "model") {
      const model = this._models.find((m) => m.id === current.id);
      if (model) this._scene.pulseSelection(model.vrm);
    } else {
      this._objects.focus(current.id);
    }
  }

  _selectEntry(entry) {
    if (!entry) return;
    // 物を選んだら「オブジェクト」タブ、物からモデルに戻ったら「ボーン」タブを開く(モデルからモデルのときは、開いているタブのまま)
    const before = this._currentSelection()?.kind;
    if (entry.kind === "object" && before !== "object") this._showObjectTab();
    if (entry.kind === "model" && before === "object") this._showBoneTab();
    if (entry.kind === "model") {
      this._activateModel(entry.id);
      const model = this._models.find((m) => m.id === entry.id);
      if (model) this._scene.pulseSelection(model.vrm);
    } else {
      this._objects.select(entry.id);
      this._objects.focus(entry.id);
    }
  }

  /** 前(-1)/次(+1)のモデル・オブジェクトを選ぶ。端はつながっている。 */
  _stepSelection(step) {
    const entries = this._selectionEntries();
    if (entries.length < 2) return;
    const current = this._currentSelection(entries);
    const index = current ? entries.indexOf(current) : 0;
    this._selectEntry(
      entries[(index + step + entries.length) % entries.length],
    );
  }

  /** ✕ボタン: 1回目で赤くして確認の通知を出し、3秒以内の2回目で削除する。 */
  _onSelectionDelete() {
    const current = this._currentSelection();
    if (!current) return;
    if (!this._deleteArmed) {
      this._deleteArmed = true;
      this._setDeleteArmedUi(true);
      this._showToast(tr("sel.003", current.name), "warning");
      this._deleteTimer = setTimeout(() => this._disarmDelete(), 3000);
      return;
    }
    this._disarmDelete();
    if (current.kind === "model") this._removeModel(current.id);
    else this._objects.remove(current.id);
  }

  _disarmDelete() {
    clearTimeout(this._deleteTimer);
    this._deleteArmed = false;
    this._setDeleteArmedUi(false);
  }

  _setDeleteArmedUi(armed) {
    document.getElementById("selection-remove")?.classList.toggle(
      "armed",
      armed,
    );
  }

  /** 右パネルを「ボーン」タブに切り替える(すでに開いていれば何もしない)。 */
  _showBoneTab() {
    this._showTab("tab-bone");
  }

  /** 右パネルを「オブジェクト」タブ(位置・向き・大きさ)に切り替える。 */
  _showObjectTab() {
    this._showTab("tab-object");
  }

  _showTab(id) {
    const radio = document.getElementById(id);
    if (radio && !radio.checked) {
      radio.checked = true;
      radio.dispatchEvent(new Event("change"));
    }
  }

  /**
   * ボーン名(Mixamo / VRoid(J_Bip_*) / Blender(.L/.R) / Unity(LeftUpperArm) / Bip001 など)から
   * VRMのヒューマノイドボーン名を推定する。分からなければ null。
   */
  _guessVrmBoneName(rawBoneName) {
    const exact = this._getVrmBoneNameFromFbxBoneName(rawBoneName);
    if (exact) return exact;
    // camelCase と記号で単語に分け、プレフィックス類を除く
    const tokens = rawBoneName
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toLowerCase());
    const ignore = new Set([
      "mixamorig",
      "jbip",
      "bip001",
      "bip01",
      "armature",
      "bone",
      "cc",
      "base",
      "c",
      "def",
      "org",
      "mch",
      "j",
      "bip",
    ]);
    let side = null;
    const rest = [];
    for (const t of tokens) {
      if (t === "l" || t === "left") {
        side = "left";
        continue;
      }
      if (t === "r" || t === "right") {
        side = "right";
        continue;
      }
      if (ignore.has(t)) continue;
      // "UpperArmL" / "HandR" のような末尾の L/R にも対応
      const m = /^(.*?)(l|r)$/.exec(t);
      if (
        m && m[1] &&
        /(arm|hand|leg|foot|shoulder|clavicle|thigh|calf|toe|toes|toebase|[0-9])$/
          .test(m[1])
      ) {
        side = m[2] === "l" ? "left" : "right";
        rest.push(m[1]);
        continue;
      }
      rest.push(t);
    }
    let key = rest.join("");
    // Unreal Engine 系の連番(spine_01 / spine_02 / spine_03 / neck_01)。
    // ※ Mixamo の Spine1(=chest) とは違い、0 埋めの 2 桁なら「1本目 = spine」から数える。
    const ue = /^(spine|neck)0([1-9])$/.exec(key);
    if (ue) {
      key = ue[1] === "neck"
        ? (ue[2] === "1" ? "neck" : "")
        : ["", "spine", "chest", "upperchest"][Number(ue[2])] ?? "";
    }
    const center = {
      hips: "hips",
      hip: "hips",
      pelvis: "hips",
      spine: "spine",
      spine1: "chest",
      chest: "chest",
      spine2: "upperChest",
      upperchest: "upperChest",
      neck: "neck",
      neck1: "neck",
      head: "head",
    };
    if (center[key]) return center[key];
    if (!side) return null;
    const limb = {
      shoulder: "Shoulder",
      clavicle: "Shoulder",
      collar: "Shoulder",
      arm: "UpperArm",
      upperarm: "UpperArm",
      forearm: "LowerArm",
      lowerarm: "LowerArm",
      hand: "Hand",
      upleg: "UpperLeg",
      upperleg: "UpperLeg",
      thigh: "UpperLeg",
      leg: "LowerLeg",
      lowerleg: "LowerLeg",
      calf: "LowerLeg",
      shin: "LowerLeg",
      foot: "Foot",
      toe: "Toes",
      toes: "Toes",
      toebase: "Toes",
      ball: "Toes",
    };
    if (limb[key]) return side + limb[key];
    const finger = /^(?:hand)?(thumb|index|middle|ring|pinky|little)0?([1-4])$/
      .exec(key);
    if (finger) {
      const n = Number(finger[2]);
      const base = finger[1] === "pinky"
        ? "Little"
        : finger[1][0].toUpperCase() + finger[1].slice(1);
      const joint = finger[1] === "thumb"
        ? ["Metacarpal", "Proximal", "Distal"][n - 1]
        : ["Proximal", "Intermediate", "Distal"][n - 1];
      return joint ? side + base + joint : null;
    }
    return null;
  }

  _getVrmBoneNameFromFbxBoneName(rawBoneName) {
    const name = rawBoneName.toLowerCase().replace(/[^a-z0-9]/g, "").replace(
      /^mixamorig/,
      "",
    );
    const map = {
      hips: "hips",
      spine: "spine",
      spine1: "chest",
      spine2: "upperChest",
      neck: "neck",
      head: "head",
      leftshoulder: "leftShoulder",
      leftarm: "leftUpperArm",
      leftforearm: "leftLowerArm",
      lefthand: "leftHand",
      rightshoulder: "rightShoulder",
      rightarm: "rightUpperArm",
      rightforearm: "rightLowerArm",
      righthand: "rightHand",
      leftupleg: "leftUpperLeg",
      leftleg: "leftLowerLeg",
      leftfoot: "leftFoot",
      lefttoebase: "leftToes",
      rightupleg: "rightUpperLeg",
      rightleg: "rightLowerLeg",
      rightfoot: "rightFoot",
      righttoebase: "rightToes",
      leftthumb1: "leftThumbMetacarpal",
      leftthumb2: "leftThumbProximal",
      leftthumb3: "leftThumbDistal",
      rightthumb1: "rightThumbMetacarpal",
      rightthumb2: "rightThumbProximal",
      rightthumb3: "rightThumbDistal",
      leftindex1: "leftIndexProximal",
      leftindex2: "leftIndexIntermediate",
      leftindex3: "leftIndexDistal",
      rightindex1: "rightIndexProximal",
      rightindex2: "rightIndexIntermediate",
      rightindex3: "rightIndexDistal",
      leftmiddle1: "leftMiddleProximal",
      leftmiddle2: "leftMiddleIntermediate",
      leftmiddle3: "leftMiddleDistal",
      rightmiddle1: "rightMiddleProximal",
      rightmiddle2: "rightMiddleIntermediate",
      rightmiddle3: "rightMiddleDistal",
      leftring1: "leftRingProximal",
      leftring2: "leftRingIntermediate",
      leftring3: "leftRingDistal",
      rightring1: "rightRingProximal",
      rightring2: "rightRingIntermediate",
      rightring3: "rightRingDistal",
      leftpinky1: "leftLittleProximal",
      leftpinky2: "leftLittleIntermediate",
      leftpinky3: "leftLittleDistal",
      rightpinky1: "rightLittleProximal",
      rightpinky2: "rightLittleIntermediate",
      rightpinky3: "rightLittleDistal",
    };
    return map[name] ?? null;
  }

  /** ファイル名から小文字の拡張子(ドット無し)を返す。無ければ空文字。 */
  _getExtension(name) {
    const m = /\.([^./\\]+)$/.exec(name || "");
    return m ? m[1].toLowerCase() : "";
  }

  /**
   * 「ポーズ読込」: GLB / FBX / VRMA を拡張子で判別して、現在アクティブなモデルに適用する。
   *  - .fbx : Mixamo 等のアニメーションとして再生(良いフレームで一時停止してポーズを取る)
   *  - .vrma / .glb : 1ポーズだけの静止データ(「ポーズ保存」で出力したもの等)なら、
   *    そのままポーズとして適用する。複数フレームのアニメーションなら FBX と同様に再生する。
   * @param {File} file
   * @returns {Promise<boolean>} 成功したら true
   */
  async _loadPoseFile(file, preParsedSource = null) {
    const targetModel = this._models.find((item) =>
      item.id === this._activeModelId
    );
    if (!targetModel) return false;
    const ext = this._getExtension(file.name);
    if (!POSE_FILE_EXTENSIONS.includes(ext)) {
      this._showToast(tr("app.020"), "danger");
      return false;
    }
    if (targetModel.randomAnimationActive) {
      this._stopRandomAnimationForModel(targetModel);
    }
    try {
      const source = preParsedSource ?? await this._parseAnimationSource(file);
      if (
        source.vrmaExtension && Exporter.isStaticAnimation(source.animations[0])
      ) {
        // 静止ポーズ: アニメーションは止めて、ボーンを直接編集できる状態でポーズを適用する
        this._clearAnimation(targetModel);
        const loadedPose = await Exporter.poseFromGltf(source.gltf);
        this._applyPose(loadedPose.pose, loadedPose.expressions);
        return true;
      }
      const clip = await this._buildClipFromSource(
        source,
        targetModel.vrm,
        targetModel.restHipsHeight,
        file.name,
      );
      if (Exporter.isStaticAnimation(source.animations[0])) {
        // 1ポーズだけの静止データ(ポーズ集のGLB等): 再生せず、編集できるポーズとして適用する
        this._clearAnimation(targetModel);
        this._applyPose(this._poseFromClip(clip, targetModel.vrm));
        return true;
      }
      this._applyAnimationClip(targetModel, clip);
      return true;
    } catch (err) {
      console.error(err);
      this._showToast(err.message || tr("app.021"), "danger");
      return false;
    }
  }

  // =========================================================
  // GLB / FBX の振り分け(アニメーション or オブジェクト)
  // =========================================================

  /**
   * 解析済みの GLB / FBX / VRMA が「人型キャラクターのアニメーション」かどうか。
   *  - VRMA(VRMC_vrm_animation)は常にアニメーション
   *  - アニメーションを持たないファイルは、オブジェクト
   *  - アニメーションが動かしているノードのうち、人型のボーン(hips・腕・脚など)に
   *    対応づくものが5本以上ならアニメーション。それ以外(風車の回転のような、物自身の動き)は
   *    オブジェクトとして読み込み、その動きを再生する
   */
  _isCharacterAnimation(source) {
    if (source.vrmaExtension) return true;
    const clip = source.animations?.[0];
    if (!clip) return false;
    const bones = new Set();
    for (const track of clip.tracks) {
      const dot = track.name.lastIndexOf(".");
      if (dot < 0) continue;
      const raw = track.name.slice(0, dot).split(/[|/:]/).pop();
      const bone = source.humanBoneByNodeName?.get(raw) ??
        this._guessVrmBoneName(raw);
      if (bone) bones.add(bone);
    }
    return bones.size >= 5;
  }

  /**
   * GLB / FBX / VRMA を、中身を見てアニメーション(ポーズ)かオブジェクトかに自動で振り分けて読み込む。
   * @param {File} file
   * @param {{ animationAllowed?: boolean }} [options] false ならアニメーションは適用しない(複数同時のとき)
   * @returns {Promise<"animation"|"object"|"skipped"|null>} 失敗したら null
   */
  async _loadAnyModelFile(file, { animationAllowed = true } = {}) {
    if (!POSE_FILE_EXTENSIONS.includes(this._getExtension(file.name))) {
      this._showToast(tr("app.020"), "danger");
      return null;
    }
    let source;
    try {
      source = await this._parseAnimationSource(file);
    } catch (err) {
      console.error(err);
      this._showToast(err.message || tr("app.021"), "danger");
      return null;
    }
    if (!this._isCharacterAnimation(source)) {
      return (await this._addObjectFromFile(file)) ? "object" : null;
    }
    if (!animationAllowed) return "skipped";
    if (!this._vrm) {
      this._showToast(tr("app.014"), "warning");
      return null;
    }
    return (await this._loadPoseFile(file, source)) ? "animation" : null;
  }

  /** GLB / FBX を、アニメーションかどうかの判定をせずにオブジェクトとして追加する。 */
  async _addObjectFromFile(file) {
    this._showLoading(true);
    try {
      await this._objects.addFromFile(file);
      this._showToast(tr("obj.005", file.name), "success");
      return true;
    } catch (err) {
      console.error(err);
      this._showToast(tr("obj.006", err.message), "danger");
      return false;
    } finally {
      this._showLoading(false);
    }
  }

  _clearObjectSelection() {
    if (this._objects?.selectedId !== null) this._objects?.select(null);
  }

  /** クリップのうち、回転が対応づいたボーンの数。 */
  _countRotationTracks(clip) {
    return clip.tracks.filter((t) => t.name.endsWith(".quaternion")).length;
  }

  /** リターゲット済みクリップの最初のフレームを { ボーン名: { rotation, position } } のポーズにする。 */
  _poseFromClip(clip, vrm) {
    const uuidToBone = new Map();
    for (const boneName of ALL_BONE_NAMES) {
      const node = vrm.humanoid.getNormalizedBoneNode(boneName);
      if (node) uuidToBone.set(node.uuid, boneName);
    }
    const pose = {};
    for (const track of clip.tracks) {
      const dot = track.name.lastIndexOf(".");
      const boneName = uuidToBone.get(track.name.slice(0, dot));
      if (!boneName) continue;
      const entry = (pose[boneName] ??= {});
      if (track.name.endsWith(".quaternion")) {
        entry.rotation = Array.from(track.values.slice(0, 4));
      } else if (track.name.endsWith(".position")) {
        entry.position = Array.from(track.values.slice(0, 3));
      }
    }
    return pose;
  }

  /**
   * ミキサーを止めて登録解除し、内部に溜めたキャッシュ(アクション・バインディング)も解放する。
   * ランダム再生は1本ごとに新しいミキサーを作るため、ここで解放しておかないとGCまで残り続ける。
   */
  _disposeMixer(mixer, root) {
    if (!mixer) return;
    mixer.stopAllAction();
    if (root) mixer.uncacheRoot(root);
    this._scene.unregisterAnimationMixer(mixer);
  }

  /** モデルに設定されているアニメーション(ミキサー)を停止・解除する。 */
  _clearAnimation(model) {
    if (model.animationMixer) {
      this._disposeMixer(model.animationMixer, model.vrm.scene);
    }
    model.animationMixer = null;
    model.animationAction = null;
    if (model.id === this._activeModelId) this._updateAnimationButton(model);
  }

  /**
   * GLB / FBX / VRMA ファイルを拡張子で判別して解析し、共通の形で返す。
   * @returns {Promise<{ root: THREE.Object3D, animations: THREE.AnimationClip[], gltf?: object, vrmaExtension?: object }>}
   */
  async _parseAnimationSource(file) {
    const ext = this._getExtension(file.name);
    if (ext === "fbx") {
      const fbx = await this._parseFbx(await file.arrayBuffer());
      return { root: fbx, animations: fbx.animations };
    }
    if (ext === "glb" || ext === "vrma") {
      const gltf = await Exporter.parseGltf(file);
      return {
        root: gltf.scene,
        animations: gltf.animations,
        gltf,
        vrmaExtension: Exporter.getVrmaExtension(gltf),
        humanBoneByNodeName: await this._readHumanoidNodeNames(gltf),
      };
    }
    throw new Error(tr("app.022", file.name));
  }

  /**
   * FBX を解析する。埋め込みテクスチャがあると FBXLoader は blob: URL を作って解放しないため、
   * 大量に読み込むランダム再生ではメモリが増え続ける。このアプリは動きしか使わないので、
   * 作られた blob URL はその場で破棄し、テクスチャの読み込みは極小の画像に差し替える。
   */
  async _parseFbx(buffer) {
    // FBX は使う人が限られる割に FBXLoader(+fflate, NURBS)が重いので、初めて必要になった時に読み込む
    const { FBXLoader } = await import("three/addons/loaders/FBXLoader.js");
    const created = [];
    const original = URL.createObjectURL;
    URL.createObjectURL = (obj) => {
      const url = original.call(URL, obj);
      created.push(url);
      return url;
    };
    try {
      const manager = new THREE.LoadingManager();
      manager.setURLModifier((
        url,
      ) => (url.startsWith("blob:") ? TRANSPARENT_PIXEL : url));
      return new FBXLoader(manager).parse(buffer, "");
    } finally {
      URL.createObjectURL = original;
      for (const url of created) URL.revokeObjectURL(url);
    }
  }

  /** GLB が VRM(1.0 / 0.x)のヒューマノイド定義を持っていれば、ノード名 → ボーン名の対応を返す。 */
  async _readHumanoidNodeNames(gltf) {
    const ext = gltf.parser.json.extensions || {};
    let entries = [];
    if (ext.VRMC_vrm?.humanoid?.humanBones) {
      entries = Object.entries(ext.VRMC_vrm.humanoid.humanBones).map((
        [bone, v],
      ) => [bone, v.node]);
    } else if (Array.isArray(ext.VRM?.humanoid?.humanBones)) {
      entries = ext.VRM.humanoid.humanBones.map((v) => [v.bone, v.node]);
    }
    if (!entries.length) return null;
    const map = new Map();
    for (const [bone, index] of entries) {
      const node = await gltf.parser.getDependency("node", index);
      if (node) map.set(node.name || node.uuid, bone);
    }
    return map;
  }

  /**
   * ファイル(GLB / FBX / VRMA)を解析し、指定VRM向けにリターゲットした THREE.AnimationClip を返す。
   * ミキサーの生成・登録などモデルの状態変更は一切行わない(純粋にクリップを作るだけ)。
   * @param {File} file
   * @param {import('@pixiv/three-vrm').VRM} vrm
   * @param {number|null} restHipsHeight - モデルの基準となるHipsの高さ(モデル読込時に
   *   一度だけ測定した固定値)。身長差補正の基準に使う。
   * @returns {Promise<THREE.AnimationClip>}
   */
  async _buildClipFromFile(file, vrm, restHipsHeight) {
    const source = await this._parseAnimationSource(file);
    return this._buildClipFromSource(source, vrm, restHipsHeight, file.name);
  }

  async _buildClipFromSource(source, vrm, restHipsHeight, fileName) {
    if (!source.animations[0]) throw new Error(tr("app.023", fileName));
    if (!source.root && !source.vrmaExtension) {
      throw new Error(tr("app.024", fileName));
    }
    return source.vrmaExtension
      ? await this._buildClipFromVrma(source, vrm, restHipsHeight, fileName)
      : this._retargetMixamoClip(source, vrm, restHipsHeight, fileName);
  }

  /** キーフレームトラックの値を素直な配列で返す(glTFのCUBICSPLINEは [入力接線, 値, 出力接線] なので値だけ取り出す)。 */
  _plainTrackValues(track, stride) {
    if (track.values.length === track.times.length * stride * 3) {
      const out = new Float32Array(track.times.length * stride);
      for (let i = 0; i < track.times.length; i++) {
        for (let k = 0; k < stride; k++) {
          out[i * stride + k] = track.values[(i * 3 + 1) * stride + k];
        }
      }
      return out;
    }
    return track.values.slice();
  }

  /**
   * VRMA(VRMC_vrm_animation)を指定VRM向けの AnimationClip にする。
   * VRMAのヒューマノイドボーンは正規化ボーン空間の回転なので、ボーン名で対応づけてそのまま使える。
   */
  async _buildClipFromVrma(source, vrm, restHipsHeight, fileName) {
    const { gltf, vrmaExtension } = source;
    const sourceClip = source.animations[0];
    const isVrm0 = vrm.meta?.metaVersion === "0";
    const humanBones = vrmaExtension.humanoid?.humanBones;
    if (!humanBones) throw new Error(tr("app.025", fileName));

    // トラック名のノード名 → VRMボーン名
    const nodeNameToBone = new Map();
    let sourceHipsHeight = 0;
    for (const [boneName, value] of Object.entries(humanBones)) {
      const node = await gltf.parser.getDependency("node", value.node);
      nodeNameToBone.set(node.name || node.uuid, boneName);
      if (boneName === "hips") {
        node.updateWorldMatrix(true, false); // シーンを持たないVRMA(このアプリの保存形式など)でも動くよう、ノード単位で更新する
        sourceHipsHeight = Math.abs(
          node.getWorldPosition(new THREE.Vector3()).y,
        );
      }
    }
    // 体格差の補正。VRMA側にスケルトンのレスト姿勢が無い(=Hipsの高さが取れない)場合は等倍。
    const hipsPositionScale = sourceHipsHeight > 1e-4 && restHipsHeight
      ? restHipsHeight / sourceHipsHeight
      : 1;

    const tracks = [];
    for (const sourceTrack of sourceClip.tracks) {
      const dotIndex = sourceTrack.name.lastIndexOf(".");
      if (dotIndex < 0) continue;
      const boneName = nodeNameToBone.get(sourceTrack.name.slice(0, dotIndex));
      const propertyName = sourceTrack.name.slice(dotIndex + 1);
      if (!boneName) continue; // 表情トラックなど
      const vrmNode = vrm.humanoid.getNormalizedBoneNode(boneName);
      if (!vrmNode) continue;
      const interpolation =
        sourceTrack.getInterpolation() === THREE.InterpolateDiscrete
          ? THREE.InterpolateDiscrete
          : undefined;

      if (propertyName === "quaternion") {
        const values = this._plainTrackValues(sourceTrack, 4);
        if (isVrm0) {
          for (let i = 0; i < values.length; i += 4) {
            values[i] *= -1;
            values[i + 2] *= -1;
          }
        }
        tracks.push(
          new THREE.QuaternionKeyframeTrack(
            `${vrmNode.uuid}.quaternion`,
            sourceTrack.times,
            values,
            interpolation,
          ),
        );
      } else if (boneName === "hips" && propertyName === "position") {
        const values = this._plainTrackValues(sourceTrack, 3).map((v, i) => {
          const scaled = v * hipsPositionScale;
          return isVrm0 && i % 3 !== 1 ? -scaled : scaled; // VRM0は前後(X/Z)の向きが逆
        });
        tracks.push(
          new THREE.VectorKeyframeTrack(
            `${vrmNode.uuid}.position`,
            sourceTrack.times,
            values,
            interpolation,
          ),
        );
      }
    }
    if (!tracks.length) throw new Error(tr("app.026", fileName));
    return new THREE.AnimationClip(
      sourceClip.name || fileName,
      sourceClip.duration,
      tracks,
    );
  }

  /**
   * Mixamo 系ではない GLB 向けに、「ソース(GLB)のレスト姿勢」と「VRMの正規化ボーンのレスト姿勢(Tポーズ)」の
   * 向きの差を求める。
   *  - Y : キャラクターの左右が +X になるよう、Y軸まわりに揃える回転(向きの違い対策)
   *  - A : ボーンごとの補正回転。「VRMのレスト時のボーン方向」を「ソースのレスト時のボーン方向(Yで揃えた後)」へ
   *        向ける最短回転。Aポーズ(腕が斜め下)のソースを、Tポーズの VRM に載せるために必要。
   *        子ボーンが無い・見つからないボーンは、親の補正をそのまま引き継ぐ。
   */
  _computeRestAlignment(root, vrm, boneToSrcNode) {
    root.updateMatrixWorld(true);
    const isVrm0 = vrm.meta?.metaVersion === "0";
    const wp = (n) => n.getWorldPosition(new THREE.Vector3());

    const Y = new THREE.Quaternion();
    const left = boneToSrcNode.get("leftUpperLeg") ??
      boneToSrcNode.get("leftUpperArm");
    const right = boneToSrcNode.get("rightUpperLeg") ??
      boneToSrcNode.get("rightUpperArm");
    if (left && right) {
      const d = wp(left).sub(wp(right));
      if (Math.hypot(d.x, d.z) > 1e-4) {
        Y.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(d.z, d.x));
      }
    }

    const vrmNode = (b) => vrm.humanoid.getNormalizedBoneNode(b);
    const childOf = (b) => {
      let c = CHILD_MAP[b] ??
        (/Hand$/.test(b)
          ? b.replace(/Hand$/, "MiddleProximal")
          : findAnyChildBoneName(b));
      // 省略されたボーン(upperChest 等)は飛ばして次の子へ
      while (c && !vrmNode(c)) c = CHILD_MAP[c] ?? findAnyChildBoneName(c);
      return c ?? null;
    };

    const A = new Map();
    const resolve = (b) => {
      if (A.has(b)) return A.get(b);
      let q = null;
      const c = childOf(b);
      const bNode = vrmNode(b), cNode = c && vrmNode(c);
      const sB = boneToSrcNode.get(b), sC = c && boneToSrcNode.get(c);
      if (bNode && cNode && sB && sC) {
        // VRM側のレスト方向(親子が直結していなくても親を辿って位置を足し合わせる)
        const dv = new THREE.Vector3();
        let n = cNode;
        while (n && n !== bNode) {
          dv.add(n.position);
          n = n.parent;
        }
        if (n === bNode) {
          if (isVrm0) {
            dv.x *= -1;
            dv.z *= -1;
          }
          const ds = wp(sC).sub(wp(sB)).applyQuaternion(Y);
          if (dv.lengthSq() > 1e-12 && ds.lengthSq() > 1e-12) {
            q = new THREE.Quaternion().setFromUnitVectors(
              dv.normalize(),
              ds.normalize(),
            );
          }
        }
      }
      if (!q) {
        const parent = PARENT_MAP[b];
        q = parent ? resolve(parent).clone() : new THREE.Quaternion();
      }
      A.set(b, q);
      return q;
    };
    for (const b of ALL_BONE_NAMES) resolve(b);

    const nodeToBone = new Map();
    for (const [b, node] of boneToSrcNode) nodeToBone.set(node, b);
    return { Y, Yinv: Y.clone().invert(), A, nodeToBone };
  }

  /**
   * Mixamo 系のボーン名を持つスケルトンアニメーション(FBX、または VRMA ではない GLB)を、
   * 指定VRM向けにリターゲットした THREE.AnimationClip にする。
   */
  _retargetMixamoClip(source, vrm, restHipsHeight, fileName) {
    const root = source.root;
    const sourceClip = source.animations[0];
    const fbx = root; // 以下の処理は FBX / GLB で共通(root 配下のノード名でボーンを引く)

    // レストポーズ(Tポーズ)時点でのワールド回転を取得するため、行列を確定させておく。
    fbx.updateMatrixWorld(true);

    const restRotationInverse = new THREE.Quaternion();
    const parentRestWorldRotation = new THREE.Quaternion();
    const quatWork = new THREE.Quaternion();
    const isVrm0 = vrm.meta?.metaVersion === "0";

    // Mixamoとモデルの身長差を補正するため、Hipsの高さの比率を求める。
    // ※ここは必ずモデル読込時に測定した固定値(restHipsHeight)を基準にすること。
    //   もし「現在のHipsの高さ」をその場で測って基準にすると、アニメーションを
    //   再生するたびに基準がわずかにズレていき、それが次のアニメーションのHips位置に
    //   反映されて…と誤差が積み重なって、徐々に地面へ沈んでいくバグになる。
    let hipsPositionScale = 1;
    const fbxHipsNode = ["mixamorigHips", "Hips"].map((n) =>
      fbx.getObjectByName(n)
    ).find(Boolean);
    if (fbxHipsNode && restHipsHeight) {
      const motionHipsHeight = fbxHipsNode.position.y;
      if (motionHipsHeight) {
        hipsPositionScale = restHipsHeight / motionHipsHeight;
      }
    }

    // GLB(Unreal / Blender 等)は、Aポーズ・Z-up・向きの違いなど、Mixamo(Tポーズ)とは
    // レスト姿勢が違うことが多い。ボーンごとの「レスト時の向き」の差を補正する。
    // FBX(Mixamo)は従来どおりの変換のまま。
    const isGlb = !!source.gltf;
    const resolveBone = (raw) =>
      source.humanBoneByNodeName?.get(raw) ?? this._guessVrmBoneName(raw);
    let align = null;
    if (isGlb) {
      const boneToSrcNode = new Map();
      for (const t of sourceClip.tracks) {
        const d = t.name.lastIndexOf(".");
        if (d < 0 || t.name.slice(d + 1) !== "quaternion") continue;
        const raw = t.name.slice(0, d).split(/[|/:]/).pop();
        const bone = resolveBone(raw);
        const node = bone && fbx.getObjectByName(raw);
        if (node && vrm.humanoid.getNormalizedBoneNode(bone)) {
          boneToSrcNode.set(bone, node);
        }
      }
      align = this._computeRestAlignment(fbx, vrm, boneToSrcNode);
      // GLB は Z-up の親ノード(root)の下にあることが多く、ローカルの y は高さではない。ワールドで高さを測る。
      const h = boneToSrcNode.get("hips");
      if (h && restHipsHeight) {
        const hipsY = h.getWorldPosition(new THREE.Vector3()).y -
          fbx.getWorldPosition(new THREE.Vector3()).y;
        hipsPositionScale = hipsY > 1e-4 ? restHipsHeight / hipsY : 1;
      }
    }

    const tracks = [];
    const unmatched = new Set();
    for (const sourceTrack of sourceClip.tracks) {
      const dotIndex = sourceTrack.name.lastIndexOf(".");
      if (dotIndex < 0) continue;
      const rawBoneName = sourceTrack.name.slice(0, dotIndex).split(/[|/:]/)
        .pop();
      const propertyName = sourceTrack.name.slice(dotIndex + 1);
      const vrmBoneName = resolveBone(rawBoneName);
      if (!vrmBoneName) {
        unmatched.add(rawBoneName);
        continue;
      }
      const vrmNode = vrm.humanoid.getNormalizedBoneNode(vrmBoneName);
      if (!vrmNode) continue;

      if (
        propertyName === "quaternion" &&
        sourceTrack instanceof THREE.QuaternionKeyframeTrack
      ) {
        const fbxBoneNode = fbx.getObjectByName(rawBoneName);
        if (!fbxBoneNode || !fbxBoneNode.parent) continue;

        // レスト時の「そのボーン自身のワールド回転の逆」と「その"FBX側"の親のワールド回転」を使い、
        // Mixamo側の回転を一旦ワールド基準の差分に変換してからVRMの正規化ボーン空間に変換する。
        // ※ここは必ずFBX側の親を使う(VRM側の親ではない)。VRMの正規化ボーンは
        //   「どのモデルでも同じ標準的なレスト姿勢になる」よう作られているため、
        //   Mixamo側だけの情報で変換できる。VRM側の親を使うと、正規化ボーンの
        //   行列が更新されていない場合や個体差でズレてねじれの原因になる。
        fbxBoneNode.getWorldQuaternion(restRotationInverse).invert();
        fbxBoneNode.parent.getWorldQuaternion(parentRestWorldRotation);

        const values = this._plainTrackValues(sourceTrack, 4);
        // GLB: 局所回転 = A_親^-1 · Y · 親レスト · q · 自分レスト^-1 · Y^-1 · A_自分(A はレスト向きの補正、Y は向きの補正)
        const pre = new THREE.Quaternion().copy(parentRestWorldRotation);
        const post = new THREE.Quaternion().copy(restRotationInverse);
        if (align) {
          const aSelf = align.A.get(vrmBoneName) ?? new THREE.Quaternion();
          let aParent = new THREE.Quaternion();
          for (let n = fbxBoneNode.parent; n; n = n.parent) {
            const b = align.nodeToBone.get(n);
            if (b) {
              aParent = align.A.get(b) ?? aParent;
              break;
            }
          }
          pre.premultiply(align.Y).premultiply(aParent.clone().invert());
          post.multiply(align.Yinv).multiply(aSelf);
        }
        for (let i = 0; i < values.length; i += 4) {
          quatWork.fromArray(values, i);
          quatWork.premultiply(pre).multiply(post);
          if (isVrm0) {
            quatWork.x *= -1;
            quatWork.z *= -1;
          }
          quatWork.toArray(values, i);
        }
        tracks.push(
          new THREE.QuaternionKeyframeTrack(
            `${vrmNode.uuid}.quaternion`,
            sourceTrack.times,
            values,
          ),
        );
      } else if (
        vrmBoneName === "hips" && propertyName === "position" &&
        sourceTrack instanceof THREE.VectorKeyframeTrack
      ) {
        let values = this._plainTrackValues(sourceTrack, 3);
        if (align) {
          // 親(root 等)の姿勢を含めたワールド位置に直し、向きを揃えてから身長比でスケールする
          const hipsNode = fbx.getObjectByName(rawBoneName);
          const parentMatrix = hipsNode?.parent?.matrixWorld;
          const origin = fbx.getWorldPosition(new THREE.Vector3());
          const v3 = new THREE.Vector3();
          values = values.slice();
          for (let i = 0; i < values.length; i += 3) {
            v3.fromArray(values, i);
            if (parentMatrix) v3.applyMatrix4(parentMatrix);
            v3.sub(origin).applyQuaternion(align.Y).toArray(values, i);
          }
        }
        values = values.map((v, i) => {
          const scaled = v * hipsPositionScale;
          return isVrm0 && i % 3 !== 1 ? -scaled : scaled; // VRM0は前後(X/Z)の向きが逆
        });
        tracks.push(
          new THREE.VectorKeyframeTrack(
            `${vrmNode.uuid}.position`,
            sourceTrack.times,
            values,
          ),
        );
      }
    }

    // 指先・つま先の末端(*_leaf, *_end)や root などは VRM に対応する骨が無いので正常。それ以外だけ、同じ内容は1回だけ知らせる。
    const unexpected = [...unmatched].filter((n) =>
      !/(^|[_.\s-])(leaf|end|nub|tip|root|armature|scene)([_.\s-]|$)|_0[4-9]_/i
        .test(n)
    );
    if (unexpected.length) {
      const signature = unexpected.join("|");
      this._reportedUnmatched ??= new Set();
      if (!this._reportedUnmatched.has(signature)) {
        this._reportedUnmatched.add(signature);
        console.info(tr("app.027", unexpected.join(", ")));
      }
    }
    const rotationTrackCount =
      tracks.filter((t) => t.name.endsWith(".quaternion")).length;
    // 頭だけ動く等、ごく一部しか対応づけられなかった場合は、気付けるようにエラーにする
    if (rotationTrackCount < 5) {
      const sample = [...unmatched].slice(0, 6).join(", ");
      throw new Error(
        sample ? tr("app.028", fileName, sample) : tr("app.029", fileName),
      );
    }
    return new THREE.AnimationClip(
      sourceClip.name || fileName,
      sourceClip.duration,
      tracks,
    );
  }

  /**
   * 組み立て済みの THREE.AnimationClip をモデルに適用し、再生を開始する。
   * 既存のミキサーがあれば止めて登録解除してから、新しいミキサーに差し替える。
   * @returns {{ mixer: THREE.AnimationMixer, action: THREE.AnimationAction }}
   */
  _applyAnimationClip(targetModel, clip) {
    if (targetModel.animationMixer) {
      this._disposeMixer(targetModel.animationMixer, targetModel.vrm.scene);
    }
    const mixer = new THREE.AnimationMixer(targetModel.vrm.scene);
    const action = mixer.clipAction(clip);
    action.play();
    targetModel.animationMixer = mixer;
    targetModel.animationAction = action;
    this._scene.registerAnimationMixer(mixer);
    if (targetModel.id === this._activeModelId) {
      this._updateAnimationButton(targetModel);
    }
    return { mixer, action };
  }

  /** アクティブなモデルで再生中(または一時停止中)の動きのクリップ。静止ポーズや再生なしなら null。 */
  _getPlayingClip() {
    const model = this._models.find((item) => item.id === this._activeModelId);
    const clip = model?.animationAction?.getClip();
    return clip && !Exporter.isStaticAnimation(clip) ? clip : null;
  }

  _toggleAnimation() {
    const model = this._models.find((item) => item.id === this._activeModelId);
    if (!model?.animationAction) return;
    model.animationAction.paused = !model.animationAction.paused;
    this._updateAnimationButton(model);
  }

  _updateAnimationButton(model) {
    const btn = this._btnToggleAnimation;
    if (!btn) return;
    const action = model?.animationAction;
    btn.disabled = !action;
    if (!action) {
      btn.innerHTML = tr("app.030");
      return;
    }
    btn.innerHTML = action.paused ? tr("app.031") : tr("app.030");
  }

  // =========================================================
  // ランダムポーズ再生
  // ../animations/list.txt に列挙された *.fbx / *.glb / *.vrma(サブディレクトリ配下を含む)から毎回ランダムに選び、
  // 1本再生し終えたら自動的に次のランダムな1本へ進み続ける。
  // =========================================================

  _toggleRandomAnimation() {
    const model = this._models.find((item) => item.id === this._activeModelId);
    if (!model) return;
    if (model.randomAnimationActive) this._stopRandomAnimationForModel(model);
    else this._startRandomAnimationForModel(model);
  }

  async _startRandomAnimationForModel(model) {
    model.randomAnimationActive = true;
    this._updateRandomAnimationButton(model);
    try {
      await this._ensureAnimationList();
    } catch (err) {
      console.error(err);
      model.randomAnimationActive = false;
      this._updateRandomAnimationButton(model);
      this._showToast(err.message || tr("app.032"), "danger");
      return;
    }
    this._playNextRandomAnimation(model);
  }

  _stopRandomAnimationForModel(model) {
    if (!model || !model.randomAnimationActive) return;
    model.randomAnimationActive = false;
    this._updateRandomAnimationButton(model);
  }

  /** 一覧(list.txt)を1回だけ取得してキャッシュし、select に反映する。失敗した場合は次回また取得し直す。 */
  _ensureAnimationList() {
    if (this._animationFileNames) {
      return Promise.resolve(this._animationFileNames);
    }
    this._animationListPromise ??= this._fetchAnimationFileNames()
      .then((names) => {
        this._animationFileNames = names;
        this._populateAnimationSelect();
        return names;
      })
      .finally(() => {
        this._animationListPromise = null;
      });
    return this._animationListPromise;
  }

  _populateAnimationSelect() {
    const select = this._selectRandomAnimation;
    select.replaceChildren(new Option(tr("app.033"), ""));
    for (const name of this._animationFileNames) {
      const option = new Option(name, name);
      option.title = name;
      select.add(option);
    }
    this._updateAnimationSelectState();
    this._syncAnimationSelect(
      this._models.find((m) => m.id === this._activeModelId),
    );
  }

  _showAnimationSelectMessage(text) {
    this._selectRandomAnimation.replaceChildren(new Option(text, ""));
    this._updateAnimationSelectState();
  }

  _updateAnimationSelectState() {
    this._selectRandomAnimation.disabled =
      !(this._modelButtonsEnabled && this._animationFileNames?.length);
  }

  /** select の表示を、そのモデルで最後に再生したポーズに合わせる(アクティブなモデルのときだけ)。 */
  _syncAnimationSelect(model) {
    if (
      !model || model.id !== this._activeModelId || !this._animationFileNames
    ) return;
    this._selectRandomAnimation.value = model.lastRandomAnimationName ?? "";
  }

  /**
   * select を手動で変えたとき。ランダム再生中なら、そのポーズに切り替えてランダム再生を続ける。
   * 停止中なら「ポーズ読込」と同じ扱いで、そのポーズを読み込む。
   */
  async _onAnimationSelectChanged() {
    const name = this._selectRandomAnimation.value;
    const model = this._models.find((item) => item.id === this._activeModelId);
    if (!name || !model) return;
    if (model.randomAnimationActive) {
      this._playNextRandomAnimation(model, 0, name);
      return;
    }
    model.lastRandomAnimationName = name;
    try {
      const res = await fetch(this._resolveAnimationUrl(name));
      if (!res.ok) throw new Error(tr("app.034", name));
      await this._loadPoseFile(
        new File([await res.blob()], name.split("/").pop()),
      );
    } catch (err) {
      console.error(name + ": " + (err?.message ?? err));
      this._showToast(err.message || tr("app.021"), "danger");
    }
  }

  /** list.txt を取得し、対応拡張子のファイルだけを相対パスの配列にして返す(空行・コメント行は無視)。 */
  async _fetchAnimationFileNames() {
    const res = await fetch(ANIMATION_LIST_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(tr("app.035", ANIMATION_LIST_URL));
    const names = (await res.text()).split(/\r?\n/)
      .map((s) => s.trim().replace(/\\/g, "/"))
      .filter((s) =>
        s && !s.startsWith("#") &&
        POSE_FILE_EXTENSIONS.includes(this._getExtension(s))
      );
    if (!names.length) throw new Error(tr("app.036"));
    return names;
  }

  /** list.txt 中の相対パス(サブディレクトリ可)を、取得用のURLにする。 */
  _resolveAnimationUrl(relativePath) {
    const encoded = relativePath.split("/").map((seg) =>
      encodeURIComponent(seg)
    ).join("/");
    return new URL(encoded, new URL(ANIMATION_LIST_URL, window.location.href))
      .href;
  }

  /**
   * ランダムに1本選んで読み込み、前のポーズから滑らかに繋いでから再生を開始する。
   * 読み込めないファイル(ボーンが対応しない GLB など)があっても止まらず、別のファイルを選び直す。
   */
  async _playNextRandomAnimation(model, failures = 0, forcedName = null) {
    if (!model.randomAnimationActive) return;
    // 新しく再生を始めるたびに番号を進める。手動切替などで途中から別の再生が始まったとき、
    // 古い方(読込中・トランジション中・再生終了待ち)が後から割り込まないようにするため。
    const token = model.randomPlayToken = (model.randomPlayToken ?? 0) + 1;
    model.transitionCancel?.();
    const names = this._animationFileNames;
    // 直前に再生したものと同じファイルが続かないようにする(候補が2つ以上ある場合)
    let name = forcedName;
    if (!name) {
      do {
        name = names[Math.floor(Math.random() * names.length)];
      } while (names.length > 1 && name === model.lastRandomAnimationName);
    }
    try {
      const res = await fetch(this._resolveAnimationUrl(name));
      if (!res.ok) throw new Error(tr("app.034", name));
      const blob = await res.blob();
      const file = new File([blob], name.split("/").pop());

      const clip = await this._buildClipFromFile(
        file,
        model.vrm,
        model.restHipsHeight,
      );
      if (!model.randomAnimationActive || model.randomPlayToken !== token) {
        return;
      }
      model.lastRandomAnimationName = name;
      this._syncAnimationSelect(model); // いま動かしているポーズを select で選択状態にする

      // 万一のズレが蓄積しないよう、次のアニメーションに移る前に一度姿勢をリセットしておく。
      // (トランジションで滑らかに繋ぐので、見た目が急に変わることはない)
      this._resetModelPose(model, { silent: true });

      await this._transitionToClip(model, clip);
      if (!model.randomAnimationActive || model.randomPlayToken !== token) {
        return;
      }

      const { mixer, action } = this._applyAnimationClip(model, clip);
      // 1本再生し終えたら止まって次に進めるよう、このアクションだけループさせない
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
      const onFinished = (event) => {
        if (event.action !== action) return;
        mixer.removeEventListener("finished", onFinished);
        if (!model.randomAnimationActive || model.randomPlayToken !== token) {
          return;
        }
        this._playNextRandomAnimation(model);
      };
      mixer.addEventListener("finished", onFinished);
    } catch (err) {
      console.error(name + ": " + (err?.message ?? err));
      if (!model.randomAnimationActive || model.randomPlayToken !== token) {
        return;
      }
      if (forcedName) this._showToast(tr("app.037", name), "warning");
      if (failures + 1 < RANDOM_ANIMATION_MAX_CONSECUTIVE_FAILURES) {
        this._playNextRandomAnimation(model, failures + 1); // このファイルは飛ばして別のものを試す
        return;
      }
      this._showToast(err.message || tr("app.038"), "danger");
      this._stopRandomAnimationForModel(model);
    }
  }

  /**
   * 現在のポーズ(直前のアニメーションが終わった姿勢、または現在ポーズしている姿勢)から、
   * 次に再生するクリップの最初のフレームの姿勢まで、RANDOM_ANIMATION_TRANSITION_S 秒かけて
   * ボーンの回転・位置を直接補間して滑らかに繋ぐ。三.jsの AnimationMixer 同士のクロスフェード
   * は同じミキサー上のアクション同士でないと使えない(このアプリは読み込むたびに新しい
   * ミキサーを作る作りのため)ので、代わりに正規化ボーンの値を毎フレーム自前で
   * slerp/lerp して繋いでいる。
   * @returns {Promise<void>}
   */
  _transitionToClip(model, clip) {
    return new Promise((resolve) => {
      const vrm = model.vrm;
      const fromByUuid = new Map();
      for (const boneName of ALL_BONE_NAMES) {
        const node = vrm.humanoid.getNormalizedBoneNode(boneName);
        if (!node) continue;
        fromByUuid.set(node.uuid, {
          node,
          quat: node.quaternion.clone(),
          pos: node.position.clone(),
        });
      }

      // 次のクリップの最初のフレーム(t=0)の値を、対象ノードごとに集める
      const toByUuid = new Map();
      for (const track of clip.tracks) {
        const dot = track.name.lastIndexOf(".");
        const uuid = track.name.slice(0, dot);
        const propertyName = track.name.slice(dot + 1);
        const from = fromByUuid.get(uuid);
        if (!from) continue;
        let entry = toByUuid.get(uuid);
        if (!entry) {
          entry = {};
          toByUuid.set(uuid, entry);
        }
        if (propertyName === "quaternion") {
          entry.quat = new THREE.Quaternion().fromArray(track.values, 0);
        } else if (propertyName === "position") {
          entry.pos = new THREE.Vector3().fromArray(track.values, 0);
        }
      }

      // 直前のミキサーは、姿勢を保持したまま(=fromの値を取り終えた後に)止めてしまってよい。
      // ここから先はトランジションの間、ボーンの値を直接書き換えて制御する。
      if (model.animationMixer) {
        this._disposeMixer(model.animationMixer, model.vrm.scene);
        model.animationMixer = null;
        model.animationAction = null;
      }

      const duration = Math.max(RANDOM_ANIMATION_TRANSITION_S, 0);
      let elapsed = 0;
      const finish = () => {
        this._scene.unregisterAnimationMixer(tween);
        model.transitionCancel = null;
        resolve();
      };
      model.transitionCancel = finish; // 途中で別のポーズに切り替えられたら、ここで打ち切る
      const tween = {
        update: (delta) => {
          elapsed += delta;
          const t = duration > 0 ? Math.min(elapsed / duration, 1) : 1;
          const eased = t * t * (3 - 2 * t); // smoothstep: 急発進・急停止を避ける
          for (const [uuid, to] of toByUuid) {
            const from = fromByUuid.get(uuid);
            if (!from) continue;
            if (to.quat) {
              from.node.quaternion.copy(from.quat).slerp(to.quat, eased);
            }
            if (to.pos) from.node.position.copy(from.pos).lerp(to.pos, eased);
          }
          if (t >= 1) finish();
        },
      };
      this._scene.registerAnimationMixer(tween);
      if (duration <= 0) tween.update(0); // トランジション無しの場合は即座に確定させる
    });
  }

  /** ランダム再生ボタンの見た目を、渡されたモデル(通常は現在アクティブなモデル)の状態に合わせる。 */
  _updateRandomAnimationButton(model) {
    const btn = this._btnRandomAnimation;
    if (!btn) return;
    const active = !!model?.randomAnimationActive;
    btn.innerHTML = active ? tr("app.039") : tr("app.040");
    // ヘッダーのアイコンボタン: 再生中は pause＋塗りつぶし色、停止中は shuffle＋アウトライン
    // 再生中は色だけで「押すと止められる」状態が分かるようにする
    btn.classList.toggle("btn-warning", active);
    btn.classList.toggle("btn-outline-secondary", !active);
    btn.classList.remove("btn-info", "btn-outline-info");
    const title = active ? tr("app.039-title") : tr("app.040-title");
    btn.title = title;
    btn.setAttribute("aria-label", title);
  }

  _removeModel(id) {
    const index = this._models.findIndex((item) => item.id === id);
    if (index < 0) return;
    const [removed] = this._models.splice(index, 1);
    this._ik.forget(removed.vrm);
    removed.randomAnimationActive = false; // ループしていれば自然に止まるようにする
    if (removed.animationMixer) {
      this._disposeMixer(removed.animationMixer, removed.vrm.scene);
    }
    this._scene.setVrms(this._models.map((item) => item.vrm));
    if (id === this._activeModelId) {
      const next = this._models[index] ?? this._models[index - 1];
      if (next) this._activateModel(next.id);
      else {
        this._activeModelId = null;
        this._vrm = null;
        this._ik.setActiveVrm(null);
        this._vrmFile = null;
        this._vrmFilename = "";
        this._boneCtrl.setVrm(null);
        this._boneSphere.setVrm(null);
        this._ui.clearBoneSelection();
        this._materialPanel.setVrm(null);
        document.getElementById("bone-list-container").innerHTML = tr(
          "app.041",
        );
        document.getElementById("expression-controls").innerHTML = tr(
          "app.041",
        );
        this._setButtonsEnabled(false);
        this._renderModelList();
      }
    } else this._renderModelList();
    this._showToast(tr("app.042", removed.name), "secondary");
  }

  _getFootGroundY() {
    const footNames = ["leftFoot", "rightFoot", "leftToes", "rightToes"];
    let ground = Infinity;
    for (const name of footNames) {
      const node = this._vrm.humanoid.getNormalizedBoneNode(name);
      if (!node) continue;
      const position = new THREE.Vector3();
      node.getWorldPosition(position);
      ground = Math.min(ground, position.y);
    }
    return Number.isFinite(ground)
      ? ground
      : new THREE.Box3().setFromObject(this._vrm.scene).min.y;
  }

  _applyPose(pose, expressions = {}) {
    const groundBefore = this._getFootGroundY();
    for (const [name, value] of Object.entries(pose)) {
      const bone = this._vrm.humanoid.getNormalizedBoneNode(name);
      if (!bone) continue;
      if (value.rotation) bone.quaternion.fromArray(value.rotation);
      if (value.position) bone.position.fromArray(value.position);
    }
    this._vrm.scene.updateMatrixWorld(true);
    const groundAfter = this._getFootGroundY();
    // 体格差で hips の平行移動量が異なっても、読込前と同じ接地高さを保つ。
    this._vrm.scene.position.y += groundBefore - groundAfter;
    this._vrm.scene.updateMatrixWorld(true);

    for (const [name, value] of Object.entries(expressions)) {
      this._vrm.expressionManager?.setValue(name, value);
    }
    this._ui.buildExpressionControls(
      this._getExpressionNames(this._vrm),
      this._getCustomExpressionNames(this._vrm),
    );
    const selected = this._boneCtrl.getSelectedBoneName();
    if (selected) {
      const bone = this._vrm.humanoid.getNormalizedBoneNode(selected);
      if (bone) this._ui.syncSlidersFromBone(selected, bone.quaternion);
    }
  }

  _applyLoadedProject(vrm, model, scene) {
    if (model.transform) {
      vrm.scene.position.fromArray(model.transform.position);
      vrm.scene.quaternion.fromArray(model.transform.quaternion);
      vrm.scene.scale.fromArray(model.transform.scale);
    }
    vrm.scene.userData.groundLift = model.groundLift ?? 0;
    for (const [name, pose] of Object.entries(model.pose || {})) {
      const bone = vrm.humanoid.getNormalizedBoneNode(name);
      if (bone) {
        bone.quaternion.fromArray(pose.rotation);
        bone.position.fromArray(pose.position);
      }
    }
    for (const [name, value] of Object.entries(model.expressions || {})) {
      vrm.expressionManager?.setValue(name, value);
    }
    if (model.materials) applyMaterialsSnapshot(vrm, model.materials);
    this._ik.restore(vrm, model.ik);
    const file = new File(
      [Exporter.dataUrlToArrayBuffer(model.data)],
      model.name,
    );
    this._models.push({
      id: "model-" + Date.now() + "-" + this._models.length,
      name: model.name,
      file,
      vrm,
      ...this._captureInitialPose(vrm),
    });
    if (scene?.background?.image) {
      this._scene.setBackgroundImage(scene.background.image);
    } else if (scene?.background?.color) {
      this._scene.setBackgroundColor(scene.background.color);
      this._applyThemeToScene();
    } // 既定色のままなら現在のテーマに合わせ、入力欄も同期する
    if (typeof scene?.gridVisible === "boolean") {
      this._scene.setGridVisible(scene.gridVisible);
    }
  }

  // =========================================================
  // ボーン操作コールバック
  // =========================================================

  /** ボーンリストからの選択 */
  _onBoneSelectFromList(boneName) {
    this._clearObjectSelection();
    this._boneCtrl.selectBoneByName(boneName);
    this._ui.selectBone(boneName);
    this._boneSphere.show(boneName);
  }

  /** キャンバス上クリックからの選択 */
  _onBoneSelectFromCanvas(boneName) {
    this._clearObjectSelection();
    this._showBoneTab();
    this._ui.selectBone(boneName);
    this._boneSphere.show(boneName);
  }

  /** 球・モデルどちらにも当たらない場所をクリック → 選択解除 */
  _onDeselect() {
    this._clearObjectSelection();
    this._ui.clearBoneSelection();
    this._boneSphere.hide();
  }

  /** ドラッグ/スライダーによるボーン変化 → スライダー同期 */
  _onBoneChange(boneName, quaternion) {
    this._ui.syncSlidersFromBone(boneName, quaternion);
  }

  /** 球の中心（起点）クリックによる操作対象トグル → トースト通知 */
  _onTargetModeToggle(mode, effectiveBoneName) {
    const label = BONE_LABELS[effectiveBoneName] ?? effectiveBoneName;
    if (mode === "parent") {
      this._showToast(
        tr("app.043", label),
        "info",
      );
    } else {
      this._showToast(tr("app.044"), "secondary");
    }
  }

  /** スライダー変化 → ボーンに適用 */
  _onSliderChange(boneName, axis, deg) {
    if (!this._vrm) return;
    const node = this._vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!node) return;

    const euler = new THREE.Euler().setFromQuaternion(node.quaternion, "XYZ");
    euler[axis] = THREE.MathUtils.degToRad(deg);
    node.quaternion.setFromEuler(euler);
  }

  /** 個別ボーンのリセット（回転・位置とも初期状態に戻す） */
  _onBoneReset(boneName) {
    if (!this._vrm) return;
    const node = this._vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!node) return;

    const initialQ = this._initialQuaternions.get(boneName);
    node.quaternion.copy(initialQ ?? new THREE.Quaternion());

    const initialP = this._initialPositions.get(boneName);
    if (initialP) node.position.copy(initialP);

    // スライダーを同期
    this._ui.syncSlidersFromBone(boneName, node.quaternion);
  }

  /** 部位(複数ボーン)をまとめてリセット */
  _onBonesReset(boneNames) {
    for (const name of boneNames) this._onBoneReset(name);
  }

  /** 部位(複数ボーン)を、可動域(data/bone-limits.json)の範囲内でランダムなポーズにする */
  async _onBonesRandom(boneNames, options = {}) {
    if (!this._vrm) return;
    try {
      const changed = await randomizeBones(this._vrm, boneNames, options);
      for (const name of changed) {
        const node = this._vrm.humanoid.getNormalizedBoneNode(name);
        this._ui.syncSlidersFromBone(name, node.quaternion);
      }
      // 髪や服は、ポーズが変わる前の位置のまま体に刺さって見えるので、
      // 新しいポーズで落ち着かせる(物理が無効のモデル・設定では何もしない)。
      // 指・目・顎だけを変えたときは、髪や服に影響しないので省く。
      if (changed.some((n) => !RANDOM_NO_SETTLE_RE.test(n))) {
        this._scene.settlePhysics(RANDOM_SETTLE_SECONDS, [this._vrm]);
      }
    } catch (e) {
      console.error("[vrm-pose-app] randomizeBones failed", e);
      this._showToast(tr("app.052"), "danger");
    }
  }

  /** 特定の軸（X/Y/Z）だけを初期回転値にリセット */
  _onAxisReset(boneName, axis) {
    if (!this._vrm) return;
    const node = this._vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!node) return;

    const initialQ = this._initialQuaternions.get(boneName) ??
      new THREE.Quaternion();
    const initialEuler = new THREE.Euler().setFromQuaternion(initialQ, "XYZ");
    const currentEuler = new THREE.Euler().setFromQuaternion(
      node.quaternion,
      "XYZ",
    );
    currentEuler[axis] = initialEuler[axis];
    node.quaternion.setFromEuler(currentEuler);

    this._ui.syncSlidersFromBone(boneName, node.quaternion);
  }

  // =========================================================
  // カメラビュー
  // =========================================================

  /**
   * 指定方向からキャラクターを見るようカメラを移動する
   * @param {'front'|'back'|'left'|'right'|'top'} view
   */
  _setCameraView(view) {
    const controls = this._scene.controls;
    const camera = this._scene.camera;
    const target = controls.target.clone(); // OrbitControls の注視点

    // 現在のカメラ距離を維持する
    const dist = camera.position.distanceTo(target);

    // ビューごとのカメラオフセット方向（ワールド空間）
    const offsets = {
      front: new THREE.Vector3(0, 0, 1), // キャラ前方 = -Z なので +Z が正面方向
      back: new THREE.Vector3(0, 0, -1),
      right: new THREE.Vector3(1, 0, 0),
      left: new THREE.Vector3(-1, 0, 0),
      top: new THREE.Vector3(0, 1, 0),
    };

    const offset = offsets[view];
    if (!offset) return;

    const newPos = target.clone().addScaledVector(offset, dist);
    camera.position.copy(newPos);

    // 真上から見る場合は up ベクトルを調整
    if (view === "top") {
      camera.up.set(0, 0, -1);
    } else {
      camera.up.set(0, 1, 0);
    }

    camera.lookAt(target);
    controls.update();
  }

  /**
   * 選択中のものの目線で見る。
   * モデルなら、両目の中心から、頭が向いている方向を見る。
   * オブジェクトなら、高さの中央(中心)から、ランダムな水平方向を見る。
   */
  _setEyeView() {
    const current = this._currentSelection();
    if (!current) return;
    const eye = new THREE.Vector3();
    const forward = new THREE.Vector3();
    let advance = 0; // 目の中心から、前へずらす距離(目の中だと、顔の内側が見えてしまう)
    if (current.kind === "model") {
      const vrm = this._models.find((m) => m.id === current.id)?.vrm;
      if (!vrm) return;
      vrm.humanoid.update?.();
      vrm.scene.updateMatrixWorld(true);
      const bone = (name) => vrm.humanoid.getNormalizedBoneNode(name);
      const head = bone("head");
      if (!head) return;
      const leftEye = bone("leftEye"), rightEye = bone("rightEye");
      if (leftEye && rightEye) {
        eye.addVectors(
          leftEye.getWorldPosition(new THREE.Vector3()),
          rightEye.getWorldPosition(new THREE.Vector3()),
        ).multiplyScalar(0.5);
      } else {
        // 目のボーンがないモデルは、頭の根元から、頭の高さの分だけ上げる
        const scale = vrm.scene.getWorldScale(new THREE.Vector3()).x;
        eye.copy(head.getWorldPosition(new THREE.Vector3())).add(
          new THREE.Vector3(0, 0.08 * scale, 0).applyQuaternion(
            head.getWorldQuaternion(new THREE.Quaternion()),
          ),
        );
      }
      // 頭の向きのうち、体の正面側を前とする
      // (VRM0 / VRM1 で正面が +Z か -Z か違うので、左右の脚の位置から体の正面を求めて合わせる)
      const headQuat = head.getWorldQuaternion(new THREE.Quaternion());
      forward.set(0, 0, 1).applyQuaternion(headQuat);
      const lLeg = bone("leftUpperLeg");
      const rLeg = bone("rightUpperLeg");
      if (lLeg && rLeg) {
        const side = lLeg
          .getWorldPosition(new THREE.Vector3())
          .sub(rLeg.getWorldPosition(new THREE.Vector3()));
        const front = side.cross(new THREE.Vector3(0, 1, 0)); // 左 × 上 = 正面
        if (front.dot(forward) < 0) {
          forward.set(0, 0, -1).applyQuaternion(headQuat);
        }
      }
      // 目から前へレイを飛ばし、自分の顔・髪の最も遠い面の先にカメラを置く
      // (顔の厚みはモデルごとに違うので、固定距離だと内側が見えてしまう)
      const scale = vrm.scene.getWorldScale(new THREE.Vector3()).x;
      const ray = new THREE.Raycaster(
        eye,
        forward.clone().normalize(),
        0,
        0.3 * scale,
      );
      const hits = ray.intersectObject(vrm.scene, true);
      const far = hits.reduce((m, h) => Math.max(m, h.distance), 0);
      advance = Math.max(EYE_VIEW_ADVANCE * scale, far + 0.01 * scale);
    } else {
      const root = this._objects?.rootOf(current.id);
      if (!root) return;
      root.updateWorldMatrix(true, true);
      new THREE.Box3().setFromObject(root).getCenter(eye);
      const yaw = Math.random() * Math.PI * 2;
      forward.set(Math.sin(yaw), 0, Math.cos(yaw));
    }
    // 目の位置にカメラを置き、少し先を注視点にする(OrbitControls が回せる最小限の距離)
    const controls = this._scene.controls;
    const camera = this._scene.camera;
    camera.up.set(0, 1, 0);
    forward.normalize();
    camera.position.copy(eye).addScaledVector(forward, advance);
    controls.target.copy(camera.position).addScaledVector(
      forward,
      EYE_VIEW_DISTANCE,
    );
    camera.lookAt(controls.target);
    controls.update();
  }

  // =========================================================
  // ミラーリング
  // =========================================================

  /**
   * VRM から表情（Expression）名の一覧を取得する。
   * three-vrm のバージョンによってAPIの形が異なるため、複数の方法を試す。
   */
  /**
   * VRM から表情（Expression）名の一覧を取得する。
   * three-vrm のバージョンによってAPIの形が異なるため、複数の方法を試す。
   * 'neutral'（無表情）は「すべての表情を0にした状態」と同じで、
   * リセットボタンで代用できるため一覧からは除外する。
   */
  _getExpressionNames(vrm) {
    const em = vrm?.expressionManager;
    if (!em) return [];

    let names;
    if (em.expressionMap) {
      names = Object.keys(em.expressionMap);
    } else {
      const set = new Set();
      if (em.presetExpressionMap) {
        for (const key of Object.keys(em.presetExpressionMap)) set.add(key);
      }
      if (em.customExpressionMap) {
        for (const key of Object.keys(em.customExpressionMap)) set.add(key);
      }
      names = [...set];
    }

    return names.filter((name) => name.toLowerCase() !== "neutral");
  }

  /** モデル独自(カスタム)の表情の名前。標準(プリセット)の表情とは区別して表示するために使う。 */
  _getCustomExpressionNames(vrm) {
    return Object.keys(vrm?.expressionManager?.customExpressionMap ?? {});
  }

  /** 表情スライダーの変更を VRM に反映する */
  _onExpressionChange(name, weight) {
    if (!this._vrm?.expressionManager) return;
    this._vrm.expressionManager.setValue(name, weight);
  }

  /**
   * 表情をランダムにする。すべてをバラバラに動かすと、口形や感情が混ざって破綻しやすいので、
   * 「感情を1つ」「口の形を1つ(半分の確率)」「まばたき(1/4の確率)」を選ぶ。
   * モデル独自(カスタム)の表情は、何を動かすか分からず顔が崩れることがあるので対象にしない。
   */
  _randomizeExpressions() {
    const em = this._vrm?.expressionManager;
    if (!em) return;
    const names = this._getExpressionNames(this._vrm);
    const presets = em.presetExpressionMap ?? {};
    const pick = (list) => list[Math.floor(Math.random() * list.length)];
    const find = (candidates) =>
      names.filter((n) => n in presets && candidates.includes(n));
    const emotions = find(["happy", "angry", "sad", "relaxed", "surprised"]);
    const visemes = find(["aa", "ih", "ou", "ee", "oh"]);
    const blinks = find(["blink", "blinkLeft", "blinkRight"]);
    const chosen = new Map();
    const weight = (min) => min + Math.random() * (1 - min);
    if (emotions.length) chosen.set(pick(emotions), weight(0.3));
    if (visemes.length && Math.random() < 0.5) {
      chosen.set(pick(visemes), weight(0.2));
    }
    if (blinks.length && Math.random() < 0.25) chosen.set(pick(blinks), 1);
    for (const name of names) {
      const value = chosen.get(name) ?? 0;
      em.setValue(name, value);
      this._ui.setExpressionSliderValue(name, value);
    }
    this._showToast(tr("app.051"), "secondary");
  }

  /** すべての表情を 0 に戻す */
  _resetExpressions() {
    if (!this._vrm?.expressionManager) return;
    for (const name of this._getExpressionNames(this._vrm)) {
      this._vrm.expressionManager.setValue(name, 0);
    }
    this._ui.resetExpressionSliders();
    this._showToast(tr("app.045"), "secondary");
  }

  /**
   * 現在選択中のボーン（と、その子孫すべて）を、左右反対側へミラーする。
   * 例: 「左上腕」を選択して実行すると、左腕全体（上腕〜手〜指）の
   * ポーズが右腕にコピーされる。左右の対がないボーン（体幹など）を
   * 選択している場合は何もしない。
   */
  _mirrorSelectedPart() {
    if (!this._vrm) return;
    const selected = this._boneCtrl.getSelectedBoneName();
    if (!selected) return;

    const mirrorRoot = getMirrorBoneName(selected);
    if (!mirrorRoot) {
      this._showToast(tr("app.046"), "secondary");
      return;
    }

    const humanoid = this._vrm.humanoid;
    const boneNames = getDescendantBoneNames(selected);
    let count = 0;

    for (const srcName of boneNames) {
      const dstName = getMirrorBoneName(srcName);
      if (!dstName) continue; // 体幹など左右のないボーンは対象外
      const srcNode = humanoid.getNormalizedBoneNode(srcName);
      const dstNode = humanoid.getNormalizedBoneNode(dstName);
      if (!srcNode || !dstNode) continue;

      // VRM 正規化ボーンのローカル空間でのミラーリング:
      // X軸が左右方向なので、YZ成分を反転（X軸を鏡面とした鏡像）
      // q_mirror = (qx, -qy, -qz, qw)
      const q = srcNode.quaternion;
      dstNode.quaternion.set(q.x, -q.y, -q.z, q.w).normalize();
      count++;
    }

    const srcLabel = BONE_LABELS[selected] ?? selected;
    const dstLabel = BONE_LABELS[mirrorRoot] ?? mirrorRoot;
    this._showToast(tr("app.047", srcLabel, dstLabel), "primary");
  }

  // =========================================================
  // ポーズリセット
  // =========================================================

  _saveInitialPose() {
    this._initialQuaternions.clear();
    this._initialPositions.clear();
    if (!this._vrm) return;

    for (const boneName of ALL_BONE_NAMES) {
      const node = this._vrm.humanoid.getNormalizedBoneNode(boneName);
      if (node) {
        this._initialQuaternions.set(boneName, node.quaternion.clone());
        this._initialPositions.set(boneName, node.position.clone());
      }
    }
  }

  _resetPose() {
    if (!this._vrm) return;
    const model = this._models.find((item) => item.id === this._activeModelId);
    if (!model) return;
    // ユーザー操作のリセットでは、ランダム再生を止め、セレクトも先頭(未選択)に戻す
    this._stopRandomAnimationForModel(model);
    model.lastRandomAnimationName = null;
    this._syncAnimationSelect(model);
    // 一覧未取得などで _syncAnimationSelect が no-op でも、表示は先頭へ戻す
    if (this._selectRandomAnimation) this._selectRandomAnimation.value = "";
    this._grab.releaseAll(model.vrm);
    this._syncGrabUi();
    this._resetModelPose(model);
  }

  /**
   * 指定モデルの全ボーンを、そのモデル読込時に記録した姿勢(initialQuaternions/initialPositions)に戻す。
   * @param {{ silent?: boolean }} [options] silent: true ならトースト通知を出さない
   *   (ランダム再生が次のアニメーションへ移る前の内部的なリセットで使う)
   */
  _resetModelPose(model, { silent = false } = {}) {
    for (const [boneName, q] of model.initialQuaternions) {
      const node = model.vrm.humanoid.getNormalizedBoneNode(boneName);
      if (!node) continue;
      node.quaternion.copy(q);
      const p = model.initialPositions.get(boneName);
      if (p) node.position.copy(p);
    }

    if (model.id !== this._activeModelId) return;
    // アクティブなモデルの場合は、スライダーも同期
    const selected = this._boneCtrl.getSelectedBoneName();
    if (selected) {
      const node = model.vrm.humanoid.getNormalizedBoneNode(selected);
      if (node) this._ui.syncSlidersFromBone(selected, node.quaternion);
    }

    if (!silent) this._showToast(tr("app.048"), "secondary");
  }

  // =========================================================
  // キーボードショートカット
  // =========================================================

  _onKeyDown(e) {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;

    switch (e.key.toLowerCase()) {
      case "f":
        this._setCameraView("front");
        break;
      case "b":
        this._setCameraView("back");
        break;
      case "r":
        this._setCameraView("right");
        break;
      case "l":
        this._setCameraView("left");
        break;
      case "t":
        this._setCameraView("top");
        break;
      case "e":
        this._setEyeView();
        break;
    }
  }

  // =========================================================
  // UI ヘルパー
  // =========================================================

  _showLoading(show) {
    this._loadingOverlay.classList.toggle("d-none", !show);
  }

  _setButtonsEnabled(enabled) {
    [
      this._btnLoadPose,
      this._btnToggleAnimation,
      this._btnRandomAnimation,
      this._btnSaveVrma,
      this._btnCopyPose,
      this._btnPastePose,
      this._btnSaveProject,
      this._btnScreenshot,
      this._btnCapturePortrait,
      this._btnCaptureFullBody,
      this._btnResetPose,
    ].forEach((btn) => {
      if (btn) btn.disabled = !enabled;
    });
    this._modelButtonsEnabled = enabled;
    this._updateAnimationSelectState();
  }

  _showToast(message, type = "secondary") {
    // Bootstrap toast を動的生成
    const container = this._getToastContainer();

    const toastEl = document.createElement("div");
    toastEl.className =
      `toast align-items-center text-bg-${type} border-0 mb-2`;
    toastEl.setAttribute("role", "alert");
    toastEl.setAttribute("aria-live", "assertive");
    toastEl.innerHTML = `
      <div class="d-flex">
        <div class="toast-body">${message}</div>
        <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>
      </div>
    `;

    // 連続操作で通知が積み重なって邪魔にならないよう、表示は最新の3件までにする
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toastEl);

    const toast = new bootstrap.Toast(toastEl, { delay: 3000 });
    toast.show();

    toastEl.addEventListener("hidden.bs.toast", () => toastEl.remove());
  }

  _getToastContainer() {
    let container = document.getElementById("toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      container.className = "toast-container position-fixed bottom-0 end-0 p-3";
      container.style.zIndex = "9999";
      document.body.appendChild(container);
    }
    return container;
  }
}

// アプリ起動
window.addEventListener("DOMContentLoaded", () => {
  new App();
});
