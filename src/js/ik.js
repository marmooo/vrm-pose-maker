/**
 * ik.js - 手足を指定した場所に届かせる(IK)
 *
 * 手のひらの中心を目標の点に置き、必要なら手のひらの向きも面に合わせる。
 * 関節ごとの回転(オイラー角)を未知数にして、減衰最小二乗法(DLS)で数回繰り返して解く。
 *   - 可動域(data/bone-limits.json)を、解く途中で守る。限界に達した関節は止めて、ほかの関節で補う。
 *     そのため、肩(鎖骨)・上腕・前腕のひねり・手首が、可動域の範囲で協力して届かせる。
 *   - 今の姿勢から少しずつ解くので、ひじの向きなどは急に変わらない。
 *   - 届かないときは、いちばん近づく姿勢で止まる。
 *
 * 目標点はモデルごとに世界座標で持つ。モデルを動かしても、手足は目標点に留まる。
 * 目標点は画面上の球(マーカー)として見え、ドラッグで動かせる。
 */
import * as THREE from "three";
import { settleOnFloor } from "./floor-settle.js";
import { getBoneLimit } from "./bone-limits.js";
import { ContactIndex, forgetSkinCull } from "./contact-index.js";
import { planFootOnBody, random } from "./ik-foot-on-body.js";
import { moveWithin } from "./body-collision.js";
import { captureArm, reachArm } from "./spring-grab.js";

/** 腕だけで解いたとき、手のひらと目標の距離(m)がこれ以下なら、届いたとみなす */
const ARM_ONLY_GAP = 0.05;

/**
 * IK で動かせる部位。
 *   joints: 動かす関節(根元から順)。axes はオイラー角のどの軸を未知数にするかと、その動かしやすさ(重み)。
 *           重みが小さいほど動きにくい(肩のように、できれば使いたくない関節を小さくする)。
 *   end: 先端のボーン。palm があれば、手のひらの中心を先端の点とし、手のひらの向きも合わせられる。
 */
const ARM_AXES = {
  shoulder: { y: 0.2, z: 0.2 },
  upperArm: { x: 0.4, y: 1, z: 1 },
  lowerArm: { x: 0.5, y: 1 },
  hand: { x: 0.5, y: 1, z: 1 },
};
// 体幹: 手が届かないときだけ、少しずつ体を曲げて届かせる(動きにくくしてある)
const TRUNK_AXES = { x: 0.12, y: 0.06, z: 0.12 };
// 股関節から体を曲げる(前屈): 骨盤を前へ倒し、脚は今の向きのまま残す。つま先や低い所へ届かせる
const HIP_BEND_DEFAULT = 0.02;
const LOW_HANDS = 0.7; // 両手の目標がどちらもこの高さ(m)より低いとき、体を前に倒す解き直しも試す
const HIP_BEND_FOLD = 0.2; // 届かないときの解き直し(前屈)で、腰を曲げやすくする重み
const HIP_BEND_AXES = { x: HIP_BEND_DEFAULT }; // 腕や背骨で届くうちは使わず、届かないときだけ曲げる
const SHIFT_WEIGHT = 0.01; // 置いていない足を動かす量の動きやすさ。届かない・胴にめり込むときだけ使うよう、小さくする
const SHIFT_OUT = 0.4; // 置いていない足を、外へ広げる量の上限(脚の長さに対する割合)
const SHIFT_FRONT = 0.6; // 置いていない足を、前へ出す量の上限(同)
const SHIFT_BACK = 0.3; // 置いていない足を、後ろへ引く量の上限(同)
const HIP_MOVE_AXES = { x: 0.001, y: 0.02, z: 0.003 }; // 腰の平行移動(m)。前屈と同じく、腕や背骨で届かないときだけ使う
const LIMB_ROT_RETRY = 0.35; // 膝・すねの向きがこれ(rad)以上ずれたまま続けば、初期姿勢から解き直す
const RETRY_SUPPORT_MOVE = 0.03; // 解き直しで、支えの足がこれ(m)以上動いた解は採らない
const HIP_RELEASE_CAP = 0.02; // 腰を戻す条件に足す、今の姿勢の誤差の上限(m)
const HIP_BENT_MIN = 0.03; // これ以上(rad)曲げていたら、曲げている状態とみなす
const HIP_RELEASE_ERROR = 0.002; // 曲げている腰を戻すには、曲げなくても誤差がこれ以下(m)で届くこと
const HIP_BEND_RANGE = [0, 1.4]; // rad(0° 〜 80°。後ろへは反らさない)。背骨(最大60°)と合わせて、深い前屈になる
// 立ち位置の障害物の判定。体の足元の円(半径 m)が、物の箱や他のモデルの体にかからないところを選ぶ
const STANCE_RADIUS = 0.2;
const BLOCK_DEPTH = 0.01; // 腕の入り込みがこれ(m)より深いと、体を突き抜けているとみなして、立ち位置を変える
const SELF_TRUNK = ["spine", "chest", "upperChest"];
// 腕を体の後ろの床へつくとき、立ったままでは腰が床の下へ沈むので、先に座る(脚を前へ投げ出し、上体を後ろへ倒す)。
// 座る姿勢の、股関節の曲げ(rad)・ひざの曲げ(rad)・上体を倒す角度の候補(rad)
const SEAT_HIP = 1.5;
const SEAT_KNEE = 0.15;
const SEAT_LEANS = [0.6, 0.3, 0.9];
const SEAT_SINK = 0.05; // 立ったまま床に付けて、体がこれ(m)以上床の下へ沈むときだけ、座る
const SELF_WEIGHT = 2; // 太ももや膝が自分の胴にめり込む深さ(m)を、目標の誤差(m)に対してどれだけ重く見るか
// [脚の骨, 次の骨(あれば、その間の t の位置), t, 半径]
const SELF_LEG_SAMPLES = [
  ["upper", "lower", 0.6, 0.08],
  ["upper", "lower", 0.9, 0.07],
  ["lower", null, 0, 0.06],
];
const DEPENETRATE_ITERATIONS = 4;
const DEPENETRATE_MIN = 0.003; // 体が他のモデルにこれ(m)より入り込んでいれば、押し出す
const CLEAR_TRIES = 8;
const CLEAR_SEARCHES = 2; // 同じ目標で、立ち位置を探す回数の上限 // 突き抜けないときに試す、立ち位置の数
const STANCE_STEP = Math.PI / 9; // 立ち位置の候補を探す角度の刻み
const STANCE_SHRINK = [1, 0.85, 0.7]; // 目標からの距離を、遠い順に(近いほど届きやすい)
const STANCE_INSIDE = 0.05; // 腰が物の中に入っているとみなす、物の縁からの距離(m)
const STANCE_LEAVE_RADII = [0.8, 0.7, 0.6, 0.5]; // 物の中から出るときに、手の目標から離れる距離の候補(m)
const STANCE_LOW = 0.15; // この高さより低い物(敷物など)は、またいで立てるので障害物にしない
const FOOT_SQUAT_ALLOWANCE = 0.15; // 腰を下げて届かせる分(脚の長さに対する割合)
const FOOT_ANKLE_RATIO = 0.12; // 足首の高さ(脚の長さに対する割合)
const FOOT_STAND_RATIO = 0.97; // 足を置くとき、脚をここまで伸ばせば届くとみなす
const FOOT_SQUAT_STARTS = [0.025, 0.05, 0.1, 0.2]; // 足を置くとき、腰を下げる量の初期値(脚の長さに対する割合)
const LIMB_SQUAT_STARTS = [0.1, 0.2, 0.3, 0.4, 0.5]; // 膝・すねを床に付けるときの、腰を下げる量の初期値(深く下げる)
const ARM_ANCHOR =
  /^(left|right)(Shoulder|UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/;
const LEG_TILTS = [0.2, 0.45, 0.8, 1.15]; // 足の裏を面に斜めに当てる角度の候補(rad。約 11°・26°・46°・66°)。反対の脚の内側などは、垂直には当てられない
const LIMB_ROT_BOOST = 4; // 膝・すねの向きの誤差を、通常の何倍で重く見るか
const EXTEND_ANKLE_GAP = 0.01; // 足首を伸ばすとき、つま先が床まで残す隙間(m)
const FAR_UNREACHED = 0.5; // 自分の体についていない足の目標に、これ(m)より届かないときは、姿勢を戻す
const SEED_ANALYTIC = 4; // 式で求めた姿勢のうち、良いものをいくつ初期値にするか
const SEED_SAMPLES = 800; // 足を目標へ付けるときの初期姿勢を、可動域の中から乱数で試す数
const SEED_TOP = 2; // そのうち、目標に近い上位をいくつ初期値にするか
const SEED_NORMAL_WEIGHT = 0.15; // 初期姿勢を選ぶとき、足裏の向きのずれを、距離(m)にどれだけ換算するか
const MEET_HEIGHTS = [0.15, 0.3, 0.45]; // 足と手が会う場所の候補: 床からの高さ(m)
const MEET_FORWARD = [0.1, 0.25, 0.4]; // 体の前へ(m)
const MEET_SIDE = [0.05, 0.2]; // 足の側へ(m)
const MEET_HAND_WEIGHT = 0.3; // 手が動く距離を、足の損失に足す重み
const MEET_PASSES = 10; // 手が足を迎えに行くとき、中間を取り直して解く回数の上限
const FOOT_HIP_MOVE_Y = 0.1; // 足を置くときの、腰を下げやすさ(手のときより大きく動かす)
const LEG_AXES = {
  upperLeg: { x: 1, y: 0.4, z: 1 },
  lowerLeg: { x: 1, y: 0.2 },
  foot: { x: 1, y: 0.5, z: 1 },
};
function armChain(side, color) {
  return {
    joints: [
      { bone: "hips", axes: HIP_MOVE_AXES, hipMove: true, optional: true },
      {
        bone: "hips",
        axes: HIP_BEND_AXES,
        range: { x: HIP_BEND_RANGE },
        hipBend: true,
        optional: true,
      },
      { bone: "spine", axes: TRUNK_AXES, optional: true },
      { bone: "chest", axes: TRUNK_AXES, optional: true },
      { bone: "upperChest", axes: TRUNK_AXES, optional: true },
      { bone: `${side}Shoulder`, axes: ARM_AXES.shoulder, optional: true },
      { bone: `${side}UpperArm`, axes: ARM_AXES.upperArm },
      { bone: `${side}LowerArm`, axes: ARM_AXES.lowerArm },
      { bone: `${side}Hand`, axes: ARM_AXES.hand },
    ],
    end: `${side}Hand`,
    palm: { child: `${side}MiddleProximal` },
    side,
    collide: true, // 腕が体(胴・頭・脚・反対の腕)を突き抜けないようにする
    color,
  };
}
function legChain(side, color) {
  return {
    joints: [
      // 足が脚の長さで届かないときは、腰を下げる(しゃがむ)。反対の足は、その場に残る
      {
        bone: "hips",
        axes: { y: FOOT_HIP_MOVE_Y },
        hipMove: true,
        optional: true,
      },
      { bone: "hips", axes: {}, hipBend: true, optional: true },
      { bone: `${side}UpperLeg`, axes: LEG_AXES.upperLeg },
      { bone: `${side}LowerLeg`, axes: LEG_AXES.lowerLeg },
      { bone: `${side}Foot`, axes: LEG_AXES.foot },
    ],
    end: `${side}Foot`,
    side,
    foot: true, // 足の鎖(先端は、足裏・かかと・つま先の接触点)
    collide: true, // 脚が体(胴・反対の脚・他のモデル)を突き抜けないようにする
    color,
  };
}
// 体の点(お尻・背中など)で触れる鎖。腰と体幹だけを動かし、両足は、置いた位置のまま支えになる
const BODY_HIP_MOVE_AXES = { x: 0.1, y: 0.1, z: 0.1 };
function bodyChain(color) {
  return {
    joints: [
      { bone: "hips", axes: BODY_HIP_MOVE_AXES, hipMove: true, optional: true },
      {
        bone: "hips",
        axes: { x: 0.05 },
        range: { x: [-0.6, HIP_BEND_RANGE[1]] },
        hipBend: true,
        optional: true,
      },
      { bone: "spine", axes: TRUNK_AXES, optional: true },
      { bone: "chest", axes: TRUNK_AXES, optional: true },
      { bone: "upperChest", axes: TRUNK_AXES, optional: true },
    ],
    end: "hips",
    side: "",
    body: true, // 体の点で触れる(接触点は、BODY_PARTS の骨の上の点)
    color,
  };
}

export const IK_CHAINS = {
  leftHand: armChain("left", 0x3d6bff),
  rightHand: armChain("right", 0x3da8ff),
  leftFoot: legChain("left", 0xffd23d),
  rightFoot: legChain("right", 0x7dff6a),
  body: bodyChain(0xff9f3d),
};

const MARKER_RADIUS = 0.035;
const MARKER_OPACITY = 0.2; // 目標点の丸の濃さ(手が触れているかを見にくくしないよう、薄く)
// 解の出発点に使う、目標の手前(面の外側)への距離(m)
const VIA_DISTANCE = 0.12;
// 手のメッシュの接触点に合わせて、先端の点をずらす量の上限(m)
const CONTACT_SHIFT_LIMIT = 0.05;
const ROLL_CANDIDATES = 12; // 手のひらの回転を自動で選ぶとき、試す向きの数
const RETRY_ERROR = 0.03; // 今の姿勢から解いて、手の位置がこれ(m)より外れていれば、腕を初期姿勢に戻して解き直してみる
const STUCK_DEPTH = 0.006; // 体への入り込みがこれ(m)より深いまま続けば、はまっているとみなす
const STUCK_FRAMES = 3; // 損失がこれだけ続けて大きいと、局所解にはまっているとみなす
const WALK_TRIGGER = 0.02; // 手がこれ(m)以上届かないとき、届く立ち位置へ移動する
// 移動先の、目標までの水平距離(腕の長さに対する割合)。最初は楽に届く距離、それでも届かなければ、さらに近づく
// (これより近いと、目標が体の幅の中に入って、手が置けなくなる)
const STAND_RATIOS = [1.0, 0.7];
// 立ったままでは届かないとき、体を横たえて届かせる(うつ伏せ・仰向け・横向き)。頭の向きは水平に 8 方向、腹の向きを 4 通りから選ぶ
const LIE_HEADINGS = 8;
const LIE_PREFERENCE = { prone: 0, left: 0.1, right: 0.1, supine: 0.4 }; // 同じくらい届くなら、うつ伏せ・横向きを選ぶ
const LIE_SHOULDER_RATIO = 0.6; // 肩から目標までの水平距離(腕の長さに対する割合)
const LIE_CANDIDATES = 3;
const LIE_AFTER = 12; // 立ったままで届かない状態が、解く呼び出しでこれだけ続いたら、体を横たえてみる
const LIE_PATIENCE = 8; // 横たえたあと、届かないままこれだけ続いたら、立ち姿に戻す(回数は、解く呼び出しの数)
const LIE_PASSES = 6; // 候補を解く回数の上限(届いたら、そこで止める)
const LIE_DONE_ERROR = 0.015; // 手の位置の誤差がこれ(m)より小さければ、届いたとみなす // 届くかの簡単な判定を通った候補のうち、実際に解いて比べる数
const LIE_BONES = [
  "hips",
  "spine",
  "chest",
  "upperChest",
  "neck",
  "head",
  "leftUpperLeg",
  "leftLowerLeg",
  "leftFoot",
  "leftToes",
  "rightUpperLeg",
  "rightLowerLeg",
  "rightFoot",
  "rightToes",
];
const RELAX_STEPS = [Math.PI, 1.0, 0.5, 0.25]; // 可動域を広げる量(rad)。大きいほうから戻す
const RELAX_VIOLATION = 0.15; // 可動域を広げて解いた姿勢で、可動域を出てよい量(rad)
const REFINE_STALL = 3; // 面に寄せる仕上げで、隙間が縮まらない回がこれだけ続いたら、あきらめる
const RETRY_BUDGET_MS = 600; // 初期姿勢から解き直す試しの、時間の上限
const RETRY_INTERVAL = 24; // 解き直しの間隔(フレーム)
const TRUNK_BONES = ["spine", "chest", "upperChest"];
// 手足の関節ではなく、体を曲げる関節(初期姿勢に戻す対象から外す)
const BEND_BONES = [...TRUNK_BONES, "hips"];

// 腰の動き(前屈としゃがみ): 骨盤(hips)は、両脚の付け根の中点を中心に回し(前屈)、さらに平行移動できる(しゃがみ)。
// 脚は、前屈だけなら今の向きのまま残し、平行移動があれば、足首を元の位置に置いたまま、膝を曲げ伸ばしして追随させる。
// hips の回転と移動だけから脚と位置が決まるようにして(syncHipBend)、姿勢を戻すときも、それだけ戻せばよいようにする
const hipBendState = new WeakMap(); // hips ノード → 基準になる値

// 自分のすね・足に触れる目標(つま先を手で触る、など): 目標のある足が動くと目標ごと逃げ、足が傾くとつま先が床に潜る。
// そこで両足は、位置も向きも変えずに床に残し、腰(前屈・しゃがみ・お尻を引く)・膝・体幹・腕だけで届かせる
const OWN_LEG = /^(left|right)(LowerLeg|Foot)$/;
const isPlanted = (e) => !!e.anchor?.own && OWN_LEG.test(e.anchor.name);
// 手のひら・手の甲・指先で、太ももの骨についた膝(太ももの下側)に触れる目標。両手のとき、脚を残して解く(片手のときは、従来どおり腰を動かして解く。肘・前腕、お尻・太ももの付け根も従来どおり)
const HAND_SURFACE = new Set(["center", "heel", "back", "fingers"]);
const isKneeOnThigh = (vrm, e) => {
  const a = e.anchor;
  const m = a?.own && /^(left|right)UpperLeg$/.exec(a.name);
  if (!m || !HAND_SURFACE.has(e.part)) return false;
  const y = (b) =>
    vrm.humanoid.getNormalizedBoneNode(b).getWorldPosition(_hv1).y;
  const top = y(a.name);
  const knee = y(`${m[1]}LowerLeg`);
  return e.target.y < knee + 0.4 * (top - knee);
};
const ARM_SHAPE = /(UpperArm|LowerArm|Hand)$/;
const OTHER_ARM_SOFT = 0.05; // 反対の腕の当たり判定に入ってよい深さ(m)
const SOFT_ARM_HEIGHT = 0.3; // 腰からこれ(m)より高い目標のとき、反対の腕に入ってよい
const FLOOR_MARGIN = 0.02; // 床の下へ出てよい深さ(m)。これを超えた分は、届いていない分として数える
// 前に倒す姿勢の候補(度): 腰・背骨・胸・上胸の前屈、太ももの前屈(足を床に付けたまま、腰だけを前へ倒す)、膝の曲げ
const LEAN_SEEDS = [
  [10, 20, 10, 5, -10, 60],
  [10, 20, 10, 5, -10, 90],
];
const FLOOR_FEET_WEIGHT = 0.1; // 床に手をつくとき、足を水平に保つ重み(planted の 1 に対する割合。強いと、深くしゃがめず届かなくなる)
const FLOOR_TOUCH = 0.03; // 目標が床からこれ(m)以内なら、床に触れる目標
const PLANT_BEND_WEIGHT = 0.15; // 前屈の動きやすさ(立ったままでは届かないので、初めから使う)
const PLANT_MOVE_AXES = { x: 0.05, y: 0.05, z: 0.05 }; // 腰の平行移動の動きやすさ
const FOOT_TWIST_LENGTH = 0.15; // 足が水平からずれた角度(rad)を、つま先がずれる長さ(m)に換算する
const PLANT_ITERATIONS = 80;
const PLANT_ROT_SCALE = 0.25; // 手のひらの向きは、位置より軽く見る
const PLANT_LEG_WEIGHT = 5; // 足が浮く・傾く量(m)の重み
/** 自分の体の、自分の脚以外の部位(反対の脚・胴・頭・腕・手)に付ける足の目標か */
const isOnOtherLeg = (chain, e) =>
  !!IK_CHAINS[chain].foot && !!e.anchor?.own &&
  !isOwnPart(e.anchor.name, IK_CHAINS[chain].side, true);
/** 反対の脚に付ける足が、これ(m)より離れて止まったら、両脚をまとめて解き直す */
const LEG_MISSED = 0.03;
/** 両脚で解けなかったとき、これ(m)以内まで届いていれば、その姿勢を残す */
const LEG_NEAR = 0.06;
/** 膝・すねの位置は骨の上の点なので、表面までの半径の分(m)は、届いているものとして数える */
const LEG_LIMB = 0.06;
const PLAN_MOVE = 0.01; // 目標がこれ(m)以上動いたら、解き直す
const TOGETHER_FRAMES_LONG = 60; // 手の記憶を捨てて解き直すときの、落ち着かせるフレーム数の上限
const TOGETHER_FRAMES = 12; // 手と足を初期姿勢から解き直すとき、落ち着かせるフレーム数の上限
const PLAN_DONE = 0.015; // 解の悪さ(m)がこれより小さければ、ほかの初期姿勢は試さない
// 試す初期姿勢 [前屈(rad), 腰を下げる量, お尻を引く量, 腕を膝の外へ回す量(m)](2・3 番目は、脚の長さに対する割合)
const PLAN_SEEDS = [];
for (const out of [0, 0.2]) {
  for (const bend of [1.2, 0.7]) {
    for (const drop of [0.35, 0.55, 0.15]) {
      for (const back of [0.2, 0.05]) PLAN_SEEDS.push([bend, drop, back, out]);
    }
  }
}
/** 床の高さ。接地の機能がモデルを持ち上げた分は、含めない(解の良し悪しを、本当の床で比べる) */
const floorOf = (vrm) =>
  vrm.scene.position.y - (vrm.scene.userData.groundLift || 0);
const LEG_REACH_RATIO = 0.998; // 脚が伸び切る手前(脚の長さの割合)から、足が浮かないよう、解にペナルティをかける
const LEG_REACH_WEIGHT = 20; // 足が浮く長さ(m)を、目標の誤差(m)に対してどれだけ重く見るか
const HIP_MOVE_MIN = 0.01; // これ以上(m)動かしていたら、しゃがんでいる状態とみなす
const HIP_MIN_HEIGHT = 0.4; // しゃがんだときの腰の高さの下限(脚の長さに対する割合。床からの高さ)
const HIP_MOVE_RANGE = {
  // 脚の長さ(付け根から足首まで)に対する割合
  x: [-0.12, 0.12],
  y: [-0.55, 0.1], // 下へ(しゃがむ)。上は、脚が伸び切るところまで
  z: [-0.3, 0.3], // 前後(しゃがむときに、お尻を引く)
};
const _hv1 = new THREE.Vector3();
const _hv2 = new THREE.Vector3();
const _hv3 = new THREE.Vector3();
const _hv4 = new THREE.Vector3();
const _hv5 = new THREE.Vector3();
const _hq1 = new THREE.Quaternion();
const _hq2 = new THREE.Quaternion();
const _hq3 = new THREE.Quaternion();
const _hq4 = new THREE.Quaternion();

/** 足首の位置(親の座標系)と、脚の各骨の向き(親の座標系)。hips の親から見た座標で求める */
function legPose(hips, leg, out) {
  out.hip.copy(leg.upper.position).applyQuaternion(hips.quaternion).add(
    hips.position,
  );
  out.Qu.copy(hips.quaternion).multiply(leg.upper.quaternion);
  out.knee.copy(leg.lower.position).applyQuaternion(out.Qu).add(out.hip);
  out.Ql.copy(out.Qu).multiply(leg.lower.quaternion);
  out.ankle.copy(leg.foot.position).applyQuaternion(out.Ql).add(out.knee);
  out.Qf.copy(out.Ql).multiply(leg.foot.quaternion);
  return out;
}
const legPoseOut = () => ({
  hip: new THREE.Vector3(),
  knee: new THREE.Vector3(),
  ankle: new THREE.Vector3(),
  Qu: new THREE.Quaternion(),
  Ql: new THREE.Quaternion(),
  Qf: new THREE.Quaternion(),
});
const _lp = legPoseOut();

/** ボーンの向きを、可動域(bone-limits.json)の中へ収める */
const _fe = new THREE.Euler();
function clampToLimit(node, name, flip = 1) {
  const lim = getBoneLimit(name);
  if (!lim) return;
  _fe.setFromQuaternion(node.quaternion, lim.order);
  let changed = false;
  for (const axis of ["x", "y", "z"]) {
    const f = axis === "y" ? 1 : flip; // VRM0 は x/z の符号が、可動域(VRM1 の向き)と逆
    const v = _fe[axis] * f;
    const c = Math.min(lim[axis][1], Math.max(lim[axis][0], v));
    if (c !== v) {
      _fe[axis] = c * f;
      changed = true;
    }
  }
  if (changed) node.quaternion.setFromEuler(_fe);
}

function captureHipBend(vrm) {
  const hm = vrm.humanoid;
  const hips = hm.getNormalizedBoneNode("hips");
  const legNodes = ["left", "right"].map((side) => ({
    upper: hm.getNormalizedBoneNode(`${side}UpperLeg`),
    lower: hm.getNormalizedBoneNode(`${side}LowerLeg`),
    foot: hm.getNormalizedBoneNode(`${side}Foot`),
    footName: `${side}Foot`,
    flip: vrm.meta?.metaVersion === "0" ? -1 : 1,
  }));
  if (!hips) return null;
  for (const { upper, lower, foot } of legNodes) {
    if (
      !upper || upper.parent !== hips || !lower || lower.parent !== upper ||
      !foot || foot.parent !== lower
    ) return null;
  }
  // 前の基準が、今の姿勢とまだ合っていれば(解の続き)、それを使い続ける。
  // 合っていなければ(ポーズの読み込みや、手動の回転があった)、今の姿勢を新しい基準にする
  const old = hipBendState.get(hips);
  if (old && hipStateMatches(hips, old)) return hips;
  const [l, r] = legNodes;
  const pivot = l.upper.position.clone().add(r.upper.position).multiplyScalar(
    0.5,
  );
  const q0 = hips.quaternion.clone();
  const legs = legNodes.map((n) => {
    const leg = {
      ...n,
      qU: n.upper.quaternion.clone(),
      qL: n.lower.quaternion.clone(),
      qF: n.foot.quaternion.clone(),
      l1: n.lower.position.length(),
      l2: n.foot.position.length(),
    };
    const lp = legPose(hips, leg, legPoseOut());
    leg.pin = lp.ankle.clone(); // 足首の位置(基準の姿勢のとき)
    leg.footQ = lp.Qf.clone(); // 足の向き
    return leg;
  });
  // 体の前方(膝が曲がる向き): 左脚から右脚への向き × 上 の逆 = 左 × 上
  // 足首ではなく股関節の位置から求める(足が左右で入れ替わった姿勢で取り直しても、前後が反転しない)
  const side = _hv1.copy(l.upper.position).sub(r.upper.position)
    .applyQuaternion(q0);
  const fwd = side.clone().cross(_hv2.set(0, 1, 0));
  if (fwd.lengthSq() < 1e-8) fwd.set(0, 0, 1);
  hipBendState.set(hips, {
    pivot,
    // 親から見た、脚の付け根の中点の位置(曲げても動かない)
    center: hips.position.clone().add(pivot.clone().applyQuaternion(q0)),
    q0,
    legs,
    fwd: fwd.normalize(),
    len: Math.max(...legs.map((x) => x.l1 + x.l2)),
    t: new THREE.Vector3(), // 基準の姿勢からの、腰の平行移動
    shift: [0, 0, 0, 0], // 置いていない足を動かす量(m)。[左脚の外向き, 左脚の前向き, 右脚の外向き, 右脚の前向き]
    side: side.clone().setY(0).normalize(), // 左脚へ向く水平の向き(親の座標系)
    sig: new Float64Array(7 + 2 * 12),
  });
  const st = hipBendState.get(hips);
  hipValues(hips, st, st.sig);
  return hips;
}
/** hips と脚の、位置と向きを並べた値(sig と比べるため) */
function hipValues(hips, st, out) {
  let i = 0;
  out[i++] = hips.position.x;
  out[i++] = hips.position.y;
  out[i++] = hips.position.z;
  out[i++] = hips.quaternion.x;
  out[i++] = hips.quaternion.y;
  out[i++] = hips.quaternion.z;
  out[i++] = hips.quaternion.w;
  for (const l of st.legs) {
    for (const n of [l.upper, l.lower, l.foot]) {
      const q = n.quaternion;
      out[i++] = q.x;
      out[i++] = q.y;
      out[i++] = q.z;
      out[i++] = q.w;
    }
  }
  return out;
}
/** 最後に syncHipBend が書いた値と、今の値が同じなら、外から(ポーズの読み込みや手動の回転で)変えられていない */
function hipStateMatches(hips, st) {
  const now = hipValues(hips, st, _hipNow);
  for (let i = 0; i < now.length; i++) {
    if (Math.abs(now[i] - st.sig[i]) > 1e-9) return false;
  }
  return true;
}
const _hipNow = new Float64Array(7 + 2 * 12);
/** 腰の平行移動に合わせて、足首が元の位置のまま動かないように、脚の 2 本の骨を曲げ直す */
function solveLeg(hips, st, leg) {
  const lp = legPose(hips, leg, _lp);
  const { l1, l2 } = leg;
  const to = _hv1.copy(leg.pin).sub(lp.hip);
  const li = leg === st.legs[0] ? 0 : 1;
  const out = st.shift[li * 2], front = st.shift[li * 2 + 1];
  if (out || front) {
    to.addScaledVector(st.side, li === 0 ? out : -out).addScaledVector(
      st.fwd,
      front,
    );
  }
  const dist = to.length();
  if (dist < 1e-6) return;
  const dirT = to.multiplyScalar(1 / dist);
  const d = Math.min(l1 + l2 - 1e-4, Math.max(Math.abs(l1 - l2) + 1e-4, dist)); // 届かなければ、伸び切るところまで
  leg.over = Math.max(0, dist - (l1 + l2) * LEG_REACH_RATIO); // 足が元の位置に届かない分(伸び切る手前から数える)
  // 膝は、体の前へ曲げる(足首までの線に垂直な成分)。今の膝の出っ張りを手がかりにすると、腰が後ろへ動いたときに逆向きになる
  const pole = _hv3.copy(st.fwd);
  pole.addScaledVector(dirT, -pole.dot(dirT));
  // 足首が腰とほぼ同じ高さ以上にあるとき(床に座って脚を前へ出す・胡座など)は、前だけでは膝の向きが定まらない(横や床の下へ折れる)ので、上へ曲げる
  const wUp = Math.max(0, Math.min(1, (dirT.y + 0.35) / 0.3));
  if (wUp > 0) {
    const up = _hv5.set(0, 1, 0);
    up.addScaledVector(dirT, -up.dot(dirT));
    pole.addScaledVector(up.normalize(), 1.5 * wUp);
  }
  pole.normalize();
  const cosA = Math.max(
    -1,
    Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)),
  );
  const sinA = Math.sqrt(1 - cosA * cosA);
  const knee = _hv4.copy(dirT).multiplyScalar(l1 * cosA).addScaledVector(
    pole,
    l1 * sinA,
  )
    .add(lp.hip);
  // 太もも: 付け根から今の膝へ向いていたのを、新しい膝へ向ける
  const cur = _hv5.copy(lp.knee).sub(lp.hip).normalize();
  const want = _hv2.copy(knee).sub(lp.hip).normalize();
  const Qu2 = _hq1.setFromUnitVectors(cur, want).multiply(lp.Qu);
  leg.upper.quaternion.copy(_hq2.copy(hips.quaternion).invert()).multiply(Qu2);
  // すね: 新しい膝から今の足首へ向いていたのを、目標の足首へ向ける
  const Ql1 = _hq3.copy(Qu2).multiply(leg.lower.quaternion);
  const ankle1 = _hv5.copy(leg.foot.position).applyQuaternion(Ql1).add(knee);
  const target = _hv3.copy(dirT).multiplyScalar(d).add(lp.hip);
  const cur2 = ankle1.sub(knee).normalize();
  const want2 = _hv2.copy(target).sub(knee).normalize();
  const Ql2 = _hq4.setFromUnitVectors(cur2, want2).multiply(Ql1);
  leg.lower.quaternion.copy(_hq2.copy(Qu2).invert()).multiply(Ql2);
  // 足: 世界での向きは、基準のときのまま
  leg.foot.quaternion.copy(_hq2.copy(Ql2).invert()).multiply(leg.footQ);
  // 深くしゃがむと、足を水平に保つには、足首を可動域より曲げることになる。可動域で止める(かかとが浮く)
  const wanted = st.rigidFeet ? _hq1.copy(leg.foot.quaternion) : null;
  clampToLimit(leg.foot, leg.footName, leg.flip);
  if (wanted) {
    leg.over += wanted.angleTo(leg.foot.quaternion) * FOOT_TWIST_LENGTH *
      st.rigidFeet;
  }
}
function syncHipBend(hips) {
  const st = hipBendState.get(hips);
  if (!st) return;
  const q = hips.quaternion;
  hips.position.copy(st.center).sub(_v1.copy(st.pivot).applyQuaternion(q));
  // 脚の世界での向き = 基準のときと同じ
  const comp = _q1.copy(q).invert().multiply(st.q0);
  for (const leg of st.legs) {
    leg.over = 0;
    leg.upper.quaternion.copy(comp).multiply(leg.qU);
    leg.lower.quaternion.copy(leg.qL);
    leg.foot.quaternion.copy(leg.qF);
  }
  if (st.t.lengthSq() > 1e-10 || st.shift.some((v) => v !== 0)) {
    hips.position.add(st.t);
    for (const leg of st.legs) if (!leg.free) solveLeg(hips, st, leg); // 足を動かす脚は、鎖の関節で決める
  }
  hipValues(hips, st, st.sig);
}
/** 今の腰の平行移動(姿勢を覚えておくとき用) */
function hipOffset(vrm) {
  const hips = vrm.humanoid.getNormalizedBoneNode("hips");
  const st = hipBendState.get(hips);
  if (!st) return null;
  const t = st.t.clone();
  t.shift = st.shift.slice();
  return t;
}
/** 解の途中で hips の回転(と平行移動 t)を戻したあと、脚と位置を合わせ直す */
function settleHipBend(vrm, t = null) {
  const hips = vrm.humanoid.getNormalizedBoneNode("hips");
  const st = hips && hipBendState.get(hips);
  if (!st) return;
  if (t) {
    st.t.copy(t);
    st.shift = t.shift ? t.shift.slice() : [0, 0, 0, 0];
  }
  syncHipBend(hips);
  hips.updateMatrixWorld(true);
}
const EFFORT_WEIGHT = 0.02; // 関節を動かす量(rad)を、損失(m)に対してどれだけ重く見るか
/** 手のひらの面と、置く面とのすきま(m) */
export const SURFACE_OFFSET = 0.0005;
/** 手首のボーンの原点から見た、手のひらの面(指の腹まで含めて、いちばん出っ張る所)までの深さ(m)。手のひらは手のボーンの -Y 側(T ポーズで下向き) */
const PALM_DEPTH = 0.03;
/** 手のひらの法線(手のボーンのローカル座標)。T ポーズで両手とも下向き */
const PALM_NORMAL = new THREE.Vector3(0, -1, 0);
const BACK_NORMAL = new THREE.Vector3(0, 1, 0);

/**
 * 面に触れさせる手の部位。at: 手首から中指の付け根までを 1 としたときの、手首側からの位置、radius: 同じ長さに対する、触れる範囲の半径、
 * normal: その部位が向く方向(手のボーンのローカル座標)。
 * center は剣を握るときなど、heel(掌底)は打撃のように手のひらの下側を当てるとき、back は手の甲で触れるとき。
 */
export const HAND_PARTS = {
  center: { at: 0.6, radius: 0.25, normal: PALM_NORMAL },
  heel: { at: 0.2, radius: 0.3, normal: PALM_NORMAL },
  back: { at: 0.5, radius: 0.5, normal: BACK_NORMAL },
  // 指先(の腹)で触れる。接触は指ごとの頂点で決めるので、at・radius・normal は手の基準点と向きだけに使う
  fingers: { at: 0.6, radius: 0.25, normal: PALM_NORMAL },
  // 手以外の部位。node: 接触点がついているボーン、child: その次のボーン(骨の向きと長さを決める)、
  // t: 骨の長さに対する、触れる範囲(node の原点側が 0)、normal: 部位が向く方向(ボーンのローカル座標。VRM0 は前後が逆)、
  // noAutoRoll: 面の上での回転(部位の骨の向き)は、自分で回すまで決めない(自動では選ばない)、skip: 体の当たり判定から外す点(samples の番号。触れる部位自身)、
  // reach: 肩から接触点までの届く長さ(上腕・前腕の長さに対する割合)
  elbow: {
    node: "LowerArm",
    child: "Hand",
    t: [-0.1, 0.25],
    normal: new THREE.Vector3(0, 0, -1),
    noAutoRoll: true,
    skip: [1, 2],
    reach: [1, 0],
  },
  forearm: {
    node: "LowerArm",
    child: "Hand",
    t: [0.2, 0.9],
    normal: PALM_NORMAL,
    noAutoRoll: true,
    skip: [2, 3, 4],
    reach: [1, 0.55],
  },
};

/**
 * 面に触れさせる足の部位。tilt: つま先を上げる角度(rad。負ならかかとを上げる)。
 * sole は足裏全体(かかととつま先の両方)、heel はかかとだけ(つま先を上げる)、toe はつま先だけ(かかとを上げる)。
 */
export const FOOT_PARTS = {
  sole: { tilt: 0 },
  heel: { tilt: 0.5 },
  toe: { tilt: -0.7 },
  // 脚の途中で触れる部位(HAND_PARTS の肘・前腕と同じ書き方)。膝・すねは、面に向かう側が正面
  knee: {
    node: "LowerLeg",
    child: "Foot",
    t: [-0.05, 0.2],
    normal: new THREE.Vector3(0, 0, 1),
    noAutoRoll: true,
    skip: [1, 2],
  },
  shin: {
    node: "LowerLeg",
    child: "Foot",
    t: [0.25, 0.85],
    normal: new THREE.Vector3(0, 0, 1),
    noAutoRoll: true,
    skip: [2, 3, 4],
  },
};

/** 脚・腕の途中(膝・すね・肘・前腕)で触れる部位の定義。手のひら・足裏などなら null */
function limbPart(chainName, part) {
  const table = IK_CHAINS[chainName]?.foot ? FOOT_PARTS : HAND_PARTS;
  return table[part]?.node ? table[part] : null;
}
const BODY_MOVE_TRIGGER = 0.12; // 体の点が、目標からこれ以上水平に離れていれば、体ごと移動する(m)
const BODY_HIP_Y_MIN = -0.95; // 体の点のとき、腰を下げられる量の上限(脚の長さに対する割合。床に座れるように、深く)
const BODY_HIP_MIN_HEIGHT = 0.1; // 同、腰の高さの下限(同)
const BODY_SHIFT_FRONT = 1.1; // 同、置いていない足を前へ出せる量の上限(同。脚を伸ばして座る)
const BODY_KNEE_T = 0.3; // 下腿の点が、膝からこの割合より手前なら膝、それより先ならすね
const BODY_ALIGN_ANGLE = (50 * Math.PI) / 180; // 体の点の向きが、目標の面に向かう向きから、これ以上ずれていれば、体を向ける
const STANDARD_LEG_LENGTH = 0.85; // 標準の体の、脚(太もも+すね)の長さ(m)。距離の定数は、この体の大きさでの値
const BODY_MOVE_MAX = 1.5; // 体を動かして近づく距離の上限(m)。これより遠い目標へは、動かない
const BODY_ARM_STAND = 0.9; // 腕の点を届かせるとき、腕の長さのこの割合まで近づく
const BODY_SEAT_FRONT = 0.1; // 座るとき、体を動かす先を、目標よりこれだけ前にする(m)
/**
 * 体の点で面に触れる部位。node: 接触点がつく骨、bones: 接触の判定に使うメッシュの頂点を集める骨、
 * at: 骨の上の点(骨の座標。メッシュで合わせるまでの目安)、normal: 面に向かう側(骨の座標)
 */
export const BODY_PARTS = {
  seat: {
    node: "hips",
    bones: ["hips"],
    at: new THREE.Vector3(0, -0.05, -0.05),
    normal: new THREE.Vector3(0, -1, 0),
  },
  back: {
    node: "chest",
    bones: ["spine", "chest", "upperChest"],
    at: new THREE.Vector3(0, 0, -0.1),
    normal: new THREE.Vector3(0, 0, -1),
  },
  // モデルの上でクリックして選んだ点(bodyFrom に保存)。選んでいないときは、お尻
  pick: {
    node: "hips",
    bones: ["hips"],
    at: new THREE.Vector3(0, -0.05, -0.05),
    normal: new THREE.Vector3(0, -1, 0),
  },
};

const HEAD_AXES = { x: 0.3, y: 0.3, z: 0.3 };
const ARM_BONE =
  /^(left|right)(Shoulder|UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/;
const LEG_END_BONE = /^(left|right)(LowerLeg|Foot|Toes)$/;
/** 選んだ点が腕(肩から指先まで)の骨にあれば、その側(left / right)。なければ null */
function armSide(bone) {
  return ARM_BONE.exec(bone)?.[1] ?? null;
}
const _specCache = new Map();
/**
 * 目標に使う鎖の仕様。体の点のうち、選んだ点が腕にあれば腕の関節も、頭・首にあれば首・頭の関節も解く
 * (腰と体幹だけでは届かず、体がねじ曲がるため)
 */
function specFor(vrm, chainName, part) {
  const base = IK_CHAINS[chainName];
  if (!base?.body || part !== "pick") return base;
  const from = bodyFrom.get(vrm);
  if (!from) return base;
  const side = armSide(from.bone);
  let key = side ?? (/^(neck|head)$/.test(from.bone) ? "head" : null);
  if (!key) return base;
  key = `${chainName}:${key}`;
  if (!_specCache.has(key)) {
    _specCache.set(
      key,
      side ? { ...armChain(side, base.color), body: true, armFrom: true } : {
        ...base,
        joints: [
          ...base.joints,
          { bone: "neck", axes: HEAD_AXES, optional: true },
          { bone: "head", axes: HEAD_AXES, optional: true },
        ],
      },
    );
  }
  return _specCache.get(key);
}

const SETTLE_FRAMES = 30; // 床にめり込んだ部位を戻すまでに、IK を解く回数の上限
const BODY_NORMAL_RADIUS = 0.04; // 選んだ点の向きを求めるとき、面を平均する範囲(m)
const BODY_PICK_RADIUS = 0.1; // 選んだ点のまわりで、接触の判定に使う頂点の範囲(m)
// モデル → 選んだ体の点 { bone: 正規化ボーンの名前, p: ボーンの座標の点, n: ボーンの座標の向き(体の外向き), marker }
const bodyFrom = new WeakMap();

/** 体の点の部位の定義。選んだ点(pick)は、モデルごとに保存した点を使う(骨の座標なので、向きの補正は要らない) */
const SNAP_TRUNK_BONES = new Set(["hips", "spine", "chest", "upperChest"]);
const TRUNK_SNAP_ANGLE = 40 * Math.PI / 180;
/**
 * 腰・背中の点の法線は、体のくびれや曲面のぶん、体の軸(前・後ろ・左右・上下)から傾く。
 * そのまま面に合わせると、体が傾いたまま(頭が下がる)になるので、近い軸があれば、その向きに丸める。
 * 体を寝かせるときは、背中や腹の面を床に付ける、が自然な向きになる
 */
function snapTrunkNormal(bone, n) {
  if (!SNAP_TRUNK_BONES.has(bone)) return n;
  const axes = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [
    0,
    0,
    -1,
  ]];
  let best = null;
  let bestAngle = Infinity;
  for (const a of axes) {
    const angle = n.angleTo(_snapAxis.set(...a));
    if (angle < bestAngle) {
      bestAngle = angle;
      best = a;
    }
  }
  return bestAngle <= TRUNK_SNAP_ANGLE ? new THREE.Vector3(...best) : n;
}
const _snapAxis = new THREE.Vector3();
function bodyDef(vrm, part) {
  const from = part === "pick" ? bodyFrom.get(vrm) : null;
  // 座る(お尻の点を上向きの面に付ける)ときは、部位の「お尻」と同じ解き方にする
  // (選んだ片側の点だけで合わせると、膝や足が床の下に入り、接地の持ち上げでお尻が浮く)
  if (from?.sit) return BODY_PARTS.seat;
  if (from) {
    return {
      node: from.bone,
      bones: [from.bone],
      at: from.p,
      normal: from.n,
      raw: true,
      radius: BODY_PICK_RADIUS,
    };
  }
  return BODY_PARTS[part] ?? BODY_PARTS.seat;
}

/** 部位の表(鎖によって、手・足・体の点のどれか) */
function partTable(chainName) {
  const spec = IK_CHAINS[chainName];
  return spec?.body ? BODY_PARTS : spec?.foot ? FOOT_PARTS : HAND_PARTS;
}
function defaultPart(chainName) {
  const spec = IK_CHAINS[chainName];
  return spec?.body ? "seat" : spec?.foot ? "sole" : "center";
}

const FOOT_BAND = 0.01; // 足裏とみなす、いちばん低い点からの厚み(m)
const FOOT_POINTS_MAX = 1500;
const _footCache = new WeakMap();

const FOOT_BODY_SAMPLES = 24; // 足の本体の当たり判定に使う点の数(足のメッシュの、互いに離れた点)

/** 点の集まり(x,y,z の並び)から、互いにできるだけ離れた n 点を選ぶ(いちばん遠い点を足していく) */
function spreadPoints(pts, n) {
  const count = pts.length / 3;
  if (!count) return [];
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < pts.length; i += 3) {
    cx += pts[i];
    cy += pts[i + 1];
    cz += pts[i + 2];
  }
  cx /= count;
  cy /= count;
  cz /= count;
  const dist = new Float64Array(count).fill(Infinity);
  const out = [];
  let far = 0, fd = -1;
  for (let i = 0; i < count; i++) {
    const d = (pts[i * 3] - cx) ** 2 + (pts[i * 3 + 1] - cy) ** 2 +
      (pts[i * 3 + 2] - cz) ** 2;
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  for (let k = 0; k < Math.min(n, count); k++) {
    const x = pts[far * 3], y = pts[far * 3 + 1], z = pts[far * 3 + 2];
    out.push(new THREE.Vector3(x, y, z));
    fd = -1;
    for (let i = 0; i < count; i++) {
      const d = (pts[i * 3] - x) ** 2 + (pts[i * 3 + 1] - y) ** 2 +
        (pts[i * 3 + 2] - z) ** 2;
      if (d < dist[i]) dist[i] = d;
      if (dist[i] > fd) {
        fd = dist[i];
        far = i;
      }
    }
  }
  return out;
}

/**
 * 足(足首のボーン)の座標で、足のメッシュの頂点を集める。足首のボーンも向きも変えて使うので、ボーンの座標のまま持つ。
 * 足の向き(つま先の向き)は、つま先のボーンがあればそこへ、なければ、モデルの正面とする
 */
function footGeometry(vrm, side) {
  let byVrm = _footCache.get(vrm);
  if (!byVrm) _footCache.set(vrm, byVrm = {});
  if (byVrm[side]) return byVrm[side];
  const foot = vrm.humanoid.getNormalizedBoneNode(`${side}Foot`);
  const toes = vrm.humanoid.getNormalizedBoneNode(`${side}Toes`);
  const rawFoot = vrm.humanoid.getRawBoneNode(`${side}Foot`);
  const rawToes = vrm.humanoid.getRawBoneNode(`${side}Toes`);
  if (!foot) return null;
  vrm.humanoid.update?.();
  vrm.scene.updateMatrixWorld(true);
  const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
  const fwd = new THREE.Vector3(0, 0, flip);
  if (toes) {
    const f = toes.position.clone();
    f.y = 0;
    if (f.lengthSq() > 1e-8) fwd.copy(f.normalize());
  }
  const inv = foot.matrixWorld.clone().invert();
  const raw = [];
  const p = new THREE.Vector3();
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    o.skeleton.update();
    const si = o.geometry.attributes.skinIndex,
      sw = o.geometry.attributes.skinWeight;
    if (!si || !sw) return;
    for (let i = 0; i < si.count; i++) {
      let best = 0, bw = -1;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > bw) {
          bw = w;
          best = si.getComponent(i, k);
        }
      }
      const b = o.skeleton.bones[best];
      if (b !== rawFoot && b !== rawToes) continue;
      o.getVertexPosition(i, p).applyMatrix4(o.matrixWorld).applyMatrix4(inv);
      raw.push(p.x, p.y, p.z);
    }
  });
  let pts;
  if (raw.length >= 30) {
    const step = Math.max(1, Math.ceil(raw.length / 3 / FOOT_POINTS_MAX));
    const out = [];
    for (let i = 0; i < raw.length; i += 3 * step) {
      out.push(raw[i], raw[i + 1], raw[i + 2]);
    }
    pts = Float32Array.from(out);
  } else {
    // メッシュが見つからなければ、足首からつま先までの長さに合わせた、およその箱
    const len = toes ? Math.max(0.1, toes.position.length() * 2) : 0.2;
    const h = len * 0.4, back = len * 0.3, front = len * 0.8, w = len * 0.2;
    pts = Float32Array.from([
      ...[-w, w].flatMap((x) =>
        [-back, front].flatMap((z) => [x, -h, z * flip])
      ),
    ]);
  }
  return byVrm[side] = { pts, fwd };
}

const _shinCache = new WeakMap();
/** すね(LowerLeg)のメッシュの頂点を、ボーンの座標で返す(Float32Array。最大 max 点)。押し出しで、すねが体へ入らないか調べるのに使う */
function shinPoints(vrm, side, max) {
  let byVrm = _shinCache.get(vrm);
  if (!byVrm) _shinCache.set(vrm, byVrm = {});
  if (byVrm[side]) return byVrm[side];
  const node = vrm.humanoid.getNormalizedBoneNode(`${side}LowerLeg`);
  const rawNode = vrm.humanoid.getRawBoneNode(`${side}LowerLeg`);
  if (!node || !rawNode) return byVrm[side] = new Float32Array(0);
  vrm.humanoid.update?.();
  vrm.scene.updateMatrixWorld(true);
  const inv = node.matrixWorld.clone().invert();
  const raw = [];
  const p = new THREE.Vector3();
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    o.skeleton.update();
    const si = o.geometry.attributes.skinIndex,
      sw = o.geometry.attributes.skinWeight;
    if (!si || !sw) return;
    for (let i = 0; i < si.count; i++) {
      let best = 0, bw = -1;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > bw) {
          bw = w;
          best = si.getComponent(i, k);
        }
      }
      if (o.skeleton.bones[best] !== rawNode) continue;
      o.getVertexPosition(i, p).applyMatrix4(o.matrixWorld).applyMatrix4(inv);
      raw.push(p.x, p.y, p.z);
    }
  });
  const step = Math.max(1, Math.ceil(raw.length / 3 / max));
  const out = [];
  for (let i = 0; i < raw.length; i += 3 * step) {
    out.push(raw[i], raw[i + 1], raw[i + 2]);
  }
  return byVrm[side] = Float32Array.from(out);
}

/**
 * 足の部位の接触点(足首のボーンの座標)。
 * 面へ向かう方向(つま先を tilt だけ上げたときの、足の座標での「下」)にいちばん突き出た頂点のまわり。
 * sole は、足裏のいちばん低い面の、かかとからつま先までの中心。
 */
function footContactPoint(geo, part) {
  const { pts, fwd } = geo;
  const side = new THREE.Vector3(0, 1, 0).cross(fwd).normalize();
  const tilt = (FOOT_PARTS[part] ?? FOOT_PARTS.sole).tilt;
  const out = new THREE.Vector3();
  if (!tilt) {
    let minY = Infinity;
    for (let i = 0; i < pts.length; i += 3) minY = Math.min(minY, pts[i + 1]);
    let lo = Infinity, hi = -Infinity, lat = 0, n = 0;
    for (let i = 0; i < pts.length; i += 3) {
      if (pts[i + 1] > minY + FOOT_BAND) continue;
      const f = pts[i] * fwd.x + pts[i + 2] * fwd.z;
      lo = Math.min(lo, f);
      hi = Math.max(hi, f);
      lat += pts[i] * side.x + pts[i + 2] * side.z;
      n++;
    }
    return out.set(0, minY, 0).addScaledVector(fwd, (lo + hi) / 2)
      .addScaledVector(side, lat / n);
  }
  const c = Math.cos(tilt), s = Math.sin(tilt);
  const d = new THREE.Vector3(0, -c, 0).addScaledVector(fwd, -s);
  let max = -Infinity;
  for (let i = 0; i < pts.length; i += 3) {
    max = Math.max(max, pts[i] * d.x + pts[i + 1] * d.y + pts[i + 2] * d.z);
  }
  let n = 0;
  for (let i = 0; i < pts.length; i += 3) {
    if (pts[i] * d.x + pts[i + 1] * d.y + pts[i + 2] * d.z < max - FOOT_BAND) {
      continue;
    }
    out.x += pts[i];
    out.y += pts[i + 1];
    out.z += pts[i + 2];
    n++;
  }
  return out.multiplyScalar(1 / n);
}

/** 指の番号(1〜5)の順。UI の 1〜5 に対応する */
export const FINGER_KEYS = ["Thumb", "Index", "Middle", "Ring", "Little"];
/** 指ごとの関節(ボーン名の側より後ろの部分)と、解く軸の重み。曲げの軸だけを使う(親指は 2 軸が連動する) */
const FINGER_JOINTS = {
  Thumb: [
    ["ThumbMetacarpal", { x: 0.3, y: 0.5, z: 0.3 }],
    ["ThumbProximal", { y: 1 }], // 親指の先の 2 つの関節は、y 軸まわりに曲がる
    ["ThumbDistal", { y: 1 }],
  ],
  ...Object.fromEntries(
    ["Index", "Middle", "Ring", "Little"].map((f) => [f, [
      [`${f}Proximal`, { z: 1 }],
      [`${f}Intermediate`, { z: 1 }],
      [`${f}Distal`, { z: 1 }],
    ]]),
  ),
};
const FINGER_TILT = 0.5; // 指で触れるとき、手を面に対して傾ける量(rad)。指先から面に当たるように、手首を浮かせる
const FINGER_POINTS_MAX = 40; // 指の骨 1 本あたりの、接触の判定に使う頂点の数
const AVOID_WEIGHT = 0.6; // 触れない指を、面から逃がすための曲げやすさ(触れる指を 1 として)
const AVOID_MARGIN = 0.002; // 触れない指を、面からこれだけ離しておく(m)
const CURL_RATIO = 0.6; // 触れない指を、可動域のどこまで曲げておくか
// 握る(指を曲げていく)ときの、関節ごとの曲げの割合(可動域の曲げる側の端に対して)。指の先ほど少し浅く曲がる
const GRIP_RATIO = {
  Thumb: [1, 1, 1],
  Index: [1, 1, 0.7],
  Middle: [1, 1, 0.7],
  Ring: [1, 1, 0.7],
  Little: [1, 1, 0.7],
};
// 置いたあと、手のひら(手の骨)の実際のメッシュと、触れる面のメッシュを突き合わせて、隙間・食い込みをなくすように目標点を寄せる
const REFINE_ITERATIONS = 8; // 寄せて解き直す最大の回数
const REFINE_TOLERANCE = 0.0004; // これ以下の隙間・食い込みになれば終わり(m)
const REFINE_RADIUS = 0.12; // 目標点からこの範囲の三角形と頂点だけ調べる(m)
const GRIP_STEPS = 14; // 指を閉じていくとき、接触を調べる刻み
const GRIP_BISECT = 5; // 接触した刻みの中を、さらに二分して詰める回数
const GRIP_POINTS = 30; // 指の骨 1 本あたり、接触の判定に使う頂点の数
const GRIP_INTERVAL = 150; // 接触を調べ直す間隔(ms)。手のひらの回転をドラッグしている間などに、毎フレーム調べないため
const THUMB_CANDIDATES = 24; // 親指の姿勢の候補のうち、途中の接触まで調べて比べる数
const THUMB_PAD_GAP = 0.012; // 親指の腹と、向かい合う指の腹の間に空ける距離(m)
const GRIP_MARGIN = 0.0005; // 握るとき、体の表面からこれより内側に入ったら接触とする(m)

const MAX_ITERATIONS = 24;
const STALL_LIMIT = 3; // 誤差がほとんど減らない反復がこれだけ続いたら、打ち切る(届かないとき、毎フレーム回し切らないため)
const POS_TOLERANCE = 5e-4; // m
const ROT_TOLERANCE = 0.01; // rad
const ROT_WEIGHT = 0.12; // 向きの誤差(rad)を、位置の誤差(m)に対してどれだけ重く見るか
const DAMPING = 0.04;
const RELEASE_FAIL_DEPTH = 0.01; // 押し出してもこの深さ(m)より入っていて、目標へ届かないとき、姿勢を戻す(足の形と当たり判定の差で、これより浅い入り込みは残る)
const SCREEN_POINTS = 120; // 候補の姿勢を比べるときは、足のメッシュの点を、これだけに減らして調べる(押し出すときは RELEASE_POINTS)
const RELEASE_POINTS = 250; // 押し出すとき調べる、足のメッシュの点の数
const RELEASE_TOUCH_SHIN = 0.002; // 押し出すとき、すねのメッシュが触れる相手へ入ってよい深さ(m)
const RELEASE_BAND = 0.002; // 押し出すとき、メッシュの点が体の表面から離れる余白(m)
const RELEASE_TOUCH = 0.0; // 押し出すとき、触れる相手へ入ってよい深さ(m。足の裏のメッシュが触れる分)
const RELEASE_WEIGHT = 30; // 触れる相手から押し出すときの、突き抜けを避ける力
const COLLISION_WEIGHT = 1; // 体への突き抜けを避ける力。位置の誤差(m)と同じ重さ
const MAX_STEP = 0.35; // 1回の更新で1つの関節角を動かす上限(rad)
const FD_DELTA = 1e-3;

let rotScale = 1;
// 関節の可動域を、これ(rad)だけ広げて解く(可動域を無視して届かせてから、少しずつ戻して解くときに使う。0 なら可動域の中だけ)
let limitSlack = 0; // 手のひらの向きの合わせる強さ(位置を優先したいとき、一時的に下げる)
const _eul = new THREE.Euler();
const _q1 = new THREE.Quaternion();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _P = new THREE.Vector3();
const _N = new THREE.Vector3();
const _F = new THREE.Vector3(); // 指の向き(手首から指の付け根へ)

const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * 回転をオイラー角(未知数)にする。同じ回転を表すオイラー角は2通りあり(中央の軸が ±90° を超える場合)、
 * ひじのように中央の軸の可動域が 90° を超える関節は、可動域に収まるほうを選ぶ。
 * 戻り値は [x*flip, y, z*flip](flip は VRM0 の符号の違い)。
 */

/** 骨の今の回転が、可動域を出ている量(rad)。ねじれの別解も見て、収まる解釈があれば 0 */
function boneViolation(node, boneName, flip = 1) {
  const limit = getBoneLimit(boneName);
  if (!node || !limit) return 0;
  const e = eulerWithinLimit(node.quaternion, limit.order, limit, flip);
  let v = 0;
  ["x", "y", "z"].forEach((axis, i) => {
    v += Math.max(0, limit[axis][0] - e[i], e[i] - limit[axis][1]);
  });
  return v;
}

/** 脚の 3 つの関節(股・膝・足首)が、可動域を出ている量(rad) */
function legViolation(vrm, side) {
  const hm = vrm.humanoid;
  return ["UpperLeg", "LowerLeg", "Foot"].reduce(
    (a, b) =>
      a +
      boneViolation(
        hm.getNormalizedBoneNode(`${side}${b}`),
        `${side}${b}`,
        vrm.meta?.metaVersion === "0" ? -1 : 1,
      ),
    0,
  );
}

const LEG_LIMIT_SHRINK = 0.92; // 式で脚の姿勢を求めるとき、可動域の中心から半幅のこの割合までを使う
const LIMIT_TOLERANCE = 0.06; // 脚の関節が可動域を出てよい量(合計 rad。約 3.4°)
const RELEASE_DEPTH = 0.001; // 触れる相手へ、これ(m)より入っている点があれば、外へ押し出す
const RELEASE_PASSES = 3;
const RELEASE_ROT_SCALE = 0.25; // 押し出すときの、足の向きを合わせる強さ(普段は 1)
const RELEASE_DRIFT = 0.008; // 押し出しで、触れる点が目標から離れてよい量(m)
const UNREACHED_REVERT = 0.15; // 初期値を変えて解いても、足がこの距離(m)より離れたままなら、姿勢を戻す
const TOUCH_PENETRATION = 0.02; // 触れる相手の面へ、点が入ってよい深さ(m)。当たり判定の形は、メッシュの表面と少しずれる
const soleDownVec = new THREE.Vector3(0, -1, 0);
/** 自分の体につけた目標の識別(つけた部位と、つけた点) */
const ownKey = (e) =>
  `${e.anchor.name}:${e.anchor.p0.toArray().map((v) => v.toFixed(3))}`;
function eulerWithinLimit(q, order, limit, flip) {
  _eul.setFromQuaternion(q, order);
  const a = [_eul.x * flip, _eul.y, _eul.z * flip];
  if (!limit) return a;
  const mid = "xyz".indexOf(order[1].toLowerCase());
  const b = a.map((v, i) => wrap(i === mid ? Math.PI - v : v + Math.PI));
  const violation = (e) =>
    ["x", "y", "z"].reduce((sum, axis, i) => {
      const [lo, hi] = limit[axis];
      return sum + Math.max(0, lo - e[i], e[i] - hi);
    }, 0);
  return violation(b) < violation(a) ? b : a;
}

const HAND_SUPPORT_BONES = [
  "Hand",
  "ThumbMetacarpal",
  "ThumbProximal",
  "IndexProximal",
  "MiddleProximal",
  "RingProximal",
  "LittleProximal",
];
const HAND_SUPPORT_BAND = 0.03; // 手のひら側の端から、この範囲の頂点だけを接触の判定に使う(m)
const HAND_SUPPORT_MAX = 160;
const LIMB_SUPPORT_BINS = 4; // 前腕・すねのように長い部位の面を、骨に沿って分ける数(肘・膝のような短い部位は分けない)

/** collectHandPoints の点が、どのノードの座標か(手のひらなら手、肘・前腕・体の点なら、その部位のノード) */
function handPointsNode(vrm, chainName, part = "center") {
  const spec = IK_CHAINS[chainName];
  const limb = limbPart(chainName, part);
  const body = spec?.body ? bodyDef(vrm, part) : null;
  return vrm.humanoid.getNormalizedBoneNode(
    body ? body.node : limb ? `${spec.side}${limb.node}` : spec.end,
  );
}

/**
 * 手のひら側の頂点を、手のボーンの座標で集める。面に置くとき、手の実際のメッシュが面に触れるようにするのに使う。
 * 手のひらと指の付け根までを使う(指先は、曲がっていても面に食い込ませる)。
 * @returns {Float32Array|null} 3 つずつ並べた座標
 */
export function collectHandPoints(vrm, chainName, part = "center") {
  const spec = IK_CHAINS[chainName];
  const limb = limbPart(chainName, part);
  const body = spec?.body ? bodyDef(vrm, part) : null;
  if (!spec || (!spec.palm && !limb && !body)) return null;
  const end = vrm.humanoid.getNormalizedBoneNode(
    body ? body.node : limb ? `${spec.side}${limb.node}` : spec.end,
  );
  if (!end) return null;
  const bones = new Set(
    (body ? body.bones : limb ? [limb.node] : HAND_SUPPORT_BONES).map((n) =>
      vrm.humanoid.getRawBoneNode(body ? n : `${spec.side}${n}`)
    ).filter(Boolean),
  );
  // メッシュの頂点は生ボーンの姿勢で決まる。生ボーンは vrm.update で正規化ボーンに追いつくので、1 フレーム遅れていることがある。
  // 点を正規化ボーンの座標へ変換するので、先に生ボーンを今の姿勢に合わせる
  vrm.humanoid.update?.();
  vrm.scene.updateMatrixWorld(true);
  const inv = end.matrixWorld.clone().invert();
  const p = new THREE.Vector3();
  const pts = [];
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    o.skeleton.update();
    const si = o.geometry.attributes.skinIndex,
      sw = o.geometry.attributes.skinWeight;
    if (!si || !sw) return;
    for (let i = 0; i < si.count; i++) {
      let best = 0, bw = -1;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > bw) {
          bw = w;
          best = si.getComponent(i, k);
        }
      }
      if (!bones.has(o.skeleton.bones[best])) continue;
      o.getVertexPosition(i, p).applyMatrix4(o.matrixWorld).applyMatrix4(inv);
      pts.push(p.x, p.y, p.z);
    }
  });
  if (!pts.length) return null;
  // 触れる部位のまわり(手首から中指の付け根へ向かう線上の点を中心に、手の大きさに比例した半径)の頂点だけに絞る
  const def = body ?? limb ?? HAND_PARTS[part] ?? HAND_PARTS.center;
  const n = limb || body
    ? def.normal.clone().setZ(
      def.normal.z * (vrm.meta?.metaVersion === "0" && !def.raw ? -1 : 1),
    )
    : def.normal;
  let region = pts;
  if (body?.raw) {
    // 選んだ点のまわりの頂点だけを使う
    const near = [];
    for (let i = 0; i < pts.length; i += 3) {
      if (
        Math.hypot(
          pts[i] - body.at.x,
          pts[i + 1] - body.at.y,
          pts[i + 2] - body.at.z,
        ) <= body.radius
      ) near.push(pts[i], pts[i + 1], pts[i + 2]);
    }
    if (near.length) region = near;
  }
  if (limb) {
    // 骨の向きに沿った範囲(t)の頂点だけを使う
    const axis = vrm.humanoid.getNormalizedBoneNode(`${spec.side}${limb.child}`)
      ?.position;
    if (axis) {
      const len = axis.length();
      const inRegion = [];
      for (let i = 0; i < pts.length; i += 3) {
        const t =
          (pts[i] * axis.x + pts[i + 1] * axis.y + pts[i + 2] * axis.z) /
          (len * len);
        if (t >= limb.t[0] && t <= limb.t[1]) {
          inRegion.push(pts[i], pts[i + 1], pts[i + 2]);
        }
      }
      if (inRegion.length) region = inRegion;
    }
  }
  const finger = limb || body
    ? null
    : vrm.humanoid.getNormalizedBoneNode(spec.palm.child)?.position;
  if (finger) {
    const len = finger.length();
    const ax = finger.x * def.at,
      ay = finger.y * def.at,
      az = finger.z * def.at;
    const r = def.radius * len;
    const inRegion = [];
    for (let i = 0; i < pts.length; i += 3) {
      const rx = pts[i] - ax, ry = pts[i + 1] - ay, rz = pts[i + 2] - az;
      const d = rx * n.x + ry * n.y + rz * n.z;
      if (Math.hypot(rx - d * n.x, ry - d * n.y, rz - d * n.z) <= r) {
        inRegion.push(pts[i], pts[i + 1], pts[i + 2]);
      }
    }
    if (inRegion.length) region = inRegion;
  }
  // その部位の面側(部位の向き)の端に近い頂点だけを残す。
  // 腕・脚の途中の部位は、骨に沿って区間に分け、区間ごとに端を探す(袖口だけが広がった服でも、前腕全体の面が残る)
  const bins = limb && limb.t[1] - limb.t[0] > 0.5 ? LIMB_SUPPORT_BINS : 1;
  const axisPos = limb
    ? vrm.humanoid.getNormalizedBoneNode(`${spec.side}${limb.child}`)?.position
    : null;
  const binOf = (i) => {
    if (bins === 1 || !axisPos) return 0;
    const len2 = axisPos.lengthSq();
    const t = (region[i] * axisPos.x + region[i + 1] * axisPos.y +
      region[i + 2] * axisPos.z) / len2;
    const u = (t - limb.t[0]) / (limb.t[1] - limb.t[0]);
    return Math.min(bins - 1, Math.max(0, Math.floor(u * bins)));
  };
  const maxD = new Array(bins).fill(-Infinity);
  for (let i = 0; i < region.length; i += 3) {
    const b = binOf(i);
    maxD[b] = Math.max(
      maxD[b],
      region[i] * n.x + region[i + 1] * n.y + region[i + 2] * n.z,
    );
  }
  const kept = [];
  for (let i = 0; i < region.length; i += 3) {
    const d = region[i] * n.x + region[i + 1] * n.y + region[i + 2] * n.z;
    if (d >= maxD[binOf(i)] - HAND_SUPPORT_BAND) {
      kept.push(region[i], region[i + 1], region[i + 2]);
    }
  }
  const step = Math.max(1, Math.ceil(kept.length / 3 / HAND_SUPPORT_MAX));
  const out = [];
  for (let i = 0; i < kept.length; i += 3 * step) {
    out.push(kept[i], kept[i + 1], kept[i + 2]);
  }
  return Float32Array.from(out);
}

/**
 * 指ごとの頂点を、指の骨の座標で集める(指を曲げても、頂点は骨についていく)。
 * @param {string[]} keys FINGER_KEYS のうち、集める指
 * @returns {Object<string, {node: THREE.Object3D, pts: Float32Array}[]>|null} 指 → 骨ごとの頂点
 */
export function collectFingerPoints(vrm, chainName, keys) {
  const spec = IK_CHAINS[chainName];
  if (!spec?.palm) return null;
  vrm.humanoid.update?.();
  vrm.scene.updateMatrixWorld(true);
  const sets = {};
  const byRaw = new Map(); // 生ボーン → { node, list }
  for (const key of keys) {
    sets[key] = [];
    for (const [name] of FINGER_JOINTS[key] ?? []) {
      const raw = vrm.humanoid.getRawBoneNode(`${spec.side}${name}`);
      const node = vrm.humanoid.getNormalizedBoneNode(`${spec.side}${name}`);
      if (!raw || !node) continue;
      const entry = { node, list: [], inv: node.matrixWorld.clone().invert() };
      byRaw.set(raw, entry);
      sets[key].push(entry);
    }
  }
  const p = new THREE.Vector3();
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    o.skeleton.update();
    const si = o.geometry.attributes.skinIndex,
      sw = o.geometry.attributes.skinWeight;
    if (!si || !sw) return;
    for (let i = 0; i < si.count; i++) {
      let best = 0, bw = -1;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > bw) {
          bw = w;
          best = si.getComponent(i, k);
        }
      }
      const entry = byRaw.get(o.skeleton.bones[best]);
      if (!entry) continue;
      o.getVertexPosition(i, p).applyMatrix4(o.matrixWorld).applyMatrix4(
        entry.inv,
      );
      entry.list.push(p.x, p.y, p.z);
    }
  });
  const result = {};
  for (const key of keys) {
    result[key] = sets[key].map(({ node, list }) => {
      const step = Math.max(1, Math.ceil(list.length / 3 / FINGER_POINTS_MAX));
      const pts = [];
      for (let i = 0; i < list.length; i += 3 * step) {
        pts.push(list[i], list[i + 1], list[i + 2]);
      }
      return { node, pts: Float32Array.from(pts) };
    }).filter((e) => e.pts.length);
    if (!result[key].length) delete result[key];
  }
  return Object.keys(result).length ? result : null;
}

/** 自分の側の腕(肩・腕・手)か。自分の腕の当たり判定は、体の判定から外す */
function isOwnPart(name, side, foot = false) {
  return name.startsWith(side) &&
    (foot
      ? /(UpperLeg|LowerLeg|Foot|Toes)$/
      : /(Shoulder|UpperArm|LowerArm|Hand)$/)
      .test(name);
}

/** 選んだ点が腕にあるとき、触れる部位自身の、当たり判定の点の番号(samples。上腕 0・1、前腕 2〜4、手 5) */
/** 触れる相手の部位(骨の名前)と、当たり判定の部位の名前が、同じ腕・同じ脚の部位か。触れる相手に近づくので、その腕・脚は避けない */
function touchesPart(touch, name) {
  // 触れる相手の骨だけを許す。同じ脚でも、触れていない部位(太ももに触れるときのすね)は、貫通させない
  const part = (n) => {
    const a =
      /^(left|right)(Shoulder|UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/
        .exec(n);
    if (a) {
      const k = a[2] === "Shoulder"
        ? "UpperArm"
        : /^(UpperArm|LowerArm)$/.test(a[2])
        ? a[2]
        : "Hand";
      return `${a[1]}${k}`;
    }
    const l = /^(left|right)(UpperLeg|LowerLeg|Foot|Toes)/.exec(n);
    return l ? `${l[1]}${l[2] === "Toes" ? "Foot" : l[2]}` : n;
  };
  return part(touch) === part(name);
}

function armSkip(spec, part, vrm) {
  const from = spec.armFrom && part === "pick" ? bodyFrom.get(vrm) : null;
  if (!from) return [];
  if (/(Shoulder|UpperArm)$/.test(from.bone)) return [0, 1];
  if (/LowerArm$/.test(from.bone)) return [2, 3, 4];
  return [5];
}

/**
 * 足の裏を、位置 target、向き normal(足の裏が向く方向)に合わせる脚の姿勢を、式で求める。
 * 股関節で脚の向きを決め、膝の曲げで足首までの距離を合わせる(すねは膝の曲げしか動かない)。
 * 足の裏の向きは面に垂直に決まるが、つま先の向き(足裏の回転)と、膝の向き(脚の軸まわり)は決まらないので、一定の刻みで全部試し、
 * 可動域に収まり、楽な姿勢を選ぶ。
 * @returns {Array<{score: number, violation: number, qu: THREE.Quaternion, ql: THREE.Quaternion, qf: THREE.Quaternion}>} 良い順
 */
function analyticLeg(
  vrm,
  chainName,
  part,
  target,
  normal,
  step = Math.PI / 12,
) {
  const side = IK_CHAINS[chainName].side;
  const hm = vrm.humanoid;
  const upper = hm.getNormalizedBoneNode(`${side}UpperLeg`);
  const lower = hm.getNormalizedBoneNode(`${side}LowerLeg`);
  const foot = hm.getNormalizedBoneNode(`${side}Foot`);
  const lu = getBoneLimit(`${side}UpperLeg`);
  const ll = getBoneLimit(`${side}LowerLeg`);
  const lf = getBoneLimit(`${side}Foot`);
  if (!upper || !lower || !foot || !lu || !ll || !lf) return [];
  vrm.scene.updateMatrixWorld(true);
  const wp = (n) => n.getWorldPosition(new THREE.Vector3());
  const H = wp(upper), Kc = wp(lower), Ac = wp(foot);
  const L1 = H.distanceTo(Kc), L2 = Kc.distanceTo(Ac);
  const end = getEndPoint(vrm, chainName, part);
  if (!end) return [];
  // 足首から見た、足の裏の点と向きを、足の座標で持つ
  const qf0 = foot.getWorldQuaternion(new THREE.Quaternion());
  const qf0inv = qf0.clone().invert();
  const palmLocal = end.position.clone().sub(Ac).applyQuaternion(qf0inv);
  const nLocal = end.palmNormal.clone().applyQuaternion(qf0inv).normalize();
  const fLocal = end.fingerDir.clone().applyQuaternion(qf0inv);
  fLocal.addScaledVector(nLocal, -fLocal.dot(nLocal)).normalize();
  const parentQ = upper.parent.getWorldQuaternion(new THREE.Quaternion());
  const parentInv = parentQ.clone().invert();
  const dirLocal = lower.position.clone().normalize();
  const xLocal = new THREE.Vector3(1, 0, 0);
  xLocal.addScaledVector(dirLocal, -xLocal.dot(dirLocal)).normalize();
  const basis = (a, b) =>
    new THREE.Matrix4().makeBasis(a, b, new THREE.Vector3().crossVectors(a, b));
  const rotFrom = (la, lb, wa, wb) => {
    const m = basis(wa, wb).multiply(basis(la, lb).transpose());
    return new THREE.Quaternion().setFromRotationMatrix(m);
  };
  const s = normal.clone().normalize();
  const ref = Math.abs(s.y) < 0.9
    ? new THREE.Vector3(0, 1, 0)
    : new THREE.Vector3(1, 0, 0);
  const e1 = new THREE.Vector3().crossVectors(s, ref).normalize();
  const e2 = new THREE.Vector3().crossVectors(s, e1);
  const flipSign = vrm.meta?.metaVersion === "0" ? -1 : 1; // VRM0 は x/z の符号が、可動域(VRM1 の向き)と逆
  const half = (r) => Math.max((r[1] - r[0]) / 2, 1e-3);
  const mid = (r) => (r[0] + r[1]) / 2;
  const penalty = (q, order, limit) => {
    const e = eulerWithinLimit(q, order, limit, flipSign);
    let v = 0, c = 0;
    ["x", "y", "z"].forEach((axis, i) => {
      // 可動域の端いっぱいの姿勢は不自然なので、少し内側までを使う
      const m = mid(limit[axis]), h = half(limit[axis]) * LEG_LIMIT_SHRINK;
      const lo = m - h, hi = m + h;
      v += Math.max(0, lo - e[i], e[i] - hi);
      c += ((e[i] - mid([lo, hi])) / half([lo, hi])) ** 2;
    });
    return [v, c];
  };
  const out = [];
  // 面に垂直な向きから、少し傾けた向きも試す(届かないとき、足の裏を面に少し斜めに当てる)
  const normals = [{ n: s, tilt: 0 }];
  for (const tilt of LEG_TILTS) {
    for (let k = 0; k < 8; k++) {
      const az = (k * Math.PI) / 4;
      const dir = e1.clone().multiplyScalar(Math.cos(az)).addScaledVector(
        e2,
        Math.sin(az),
      );
      normals.push({
        n: s.clone().multiplyScalar(Math.cos(tilt)).addScaledVector(
          dir,
          Math.sin(tilt),
        ),
        tilt,
      });
    }
  }
  for (const { n: sn, tilt } of normals) {
    const refN = Math.abs(sn.y) < 0.9
      ? new THREE.Vector3(0, 1, 0)
      : new THREE.Vector3(1, 0, 0);
    const f1 = new THREE.Vector3().crossVectors(sn, refN).normalize();
    const f2 = new THREE.Vector3().crossVectors(sn, f1);
    for (let phi = 0; phi < Math.PI * 2 - 1e-6; phi += step) {
      const t = f1.clone().multiplyScalar(Math.cos(phi)).addScaledVector(
        f2,
        Math.sin(phi),
      );
      const Rf = rotFrom(nLocal, fLocal, sn, t);
      const Rfq = Rf.clone();
      const A = target.clone().sub(palmLocal.clone().applyQuaternion(Rfq));
      const axis = A.clone().sub(H);
      const d = axis.length();
      if (d > L1 + L2 - 1e-4 || d < Math.abs(L1 - L2) + 1e-4) continue; // 届かない
      axis.divideScalar(d);
      const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
      const h = Math.sqrt(Math.max(0, L1 * L1 - a * a));
      const p1 = new THREE.Vector3().crossVectors(
        axis,
        Math.abs(axis.y) < 0.9
          ? new THREE.Vector3(0, 1, 0)
          : new THREE.Vector3(1, 0, 0),
      ).normalize();
      const p2 = new THREE.Vector3().crossVectors(axis, p1);
      for (let psi = 0; psi < Math.PI * 2 - 1e-6; psi += step) {
        const K = H.clone().addScaledVector(axis, a)
          .addScaledVector(p1, h * Math.cos(psi)).addScaledVector(
            p2,
            h * Math.sin(psi),
          );
        const dT = K.clone().sub(H).divideScalar(L1);
        const sV = A.clone().sub(K).divideScalar(L2);
        const kappa = Math.acos(Math.max(-1, Math.min(1, dT.dot(sV))));
        const ax = new THREE.Vector3().crossVectors(dT, sV);
        if (ax.lengthSq() < 1e-10) continue;
        ax.normalize();
        const Ru = rotFrom(
          dirLocal,
          xLocal,
          dT,
          ax.clone().multiplyScalar(flipSign),
        ); // VRM0 は、膝を曲げる x の向きが逆。軸を反転して、曲げる向きを合わせる
        const Ruq = Ru.clone();
        const qu = parentInv.clone().multiply(Ruq);
        const ql = new THREE.Quaternion().setFromEuler(
          new THREE.Euler(kappa * flipSign, 0, 0, ll.order),
        );
        const qf = Ruq.clone().multiply(ql).invert().multiply(Rfq);
        const [v1, c1] = penalty(qu, lu.order, lu);
        const [v2, c2] = penalty(ql, ll.order, ll);
        const [v3, c3] = penalty(qf, lf.order, lf);
        const violation = v1 + v2 + v3;
        out.push({
          score: violation * 10 + (c1 + c2 + c3) * 0.01 + tilt * 0.15,
          violation,
          tilt,
          qu,
          ql,
          qf,
          palmNormal: sn.clone(),
          fingerDir: t.clone(),
        });
      }
    }
  }
  out.sort((x, y) => x.score - y.score);
  return out;
}

/** 1 つの鎖の、先端(手のひら)まわりの情報を用意する */
function prepareEnd(
  vrm,
  chainName,
  end,
  handPoints,
  part = "center",
  spec = IK_CHAINS[chainName],
) {
  const limb = limbPart(chainName, part);
  let pointNode = end; // 接触点がついているボーン(手・足以外の部位のときは、その骨)
  const palmLocal = new THREE.Vector3();
  const fingerLocal = new THREE.Vector3(1, 0, 0);
  const normalLocal = (HAND_PARTS[part] ?? HAND_PARTS.center).normal.clone();
  if (spec.foot && !limb) {
    // 足: 先端は部位の接触点、向きは足裏の向き(下)と、つま先の向き
    const geo = footGeometry(vrm, spec.side);
    if (geo) {
      palmLocal.copy(footContactPoint(geo, part));
      fingerLocal.copy(geo.fwd);
    }
    normalLocal.set(0, -1, 0);
  }
  const body = spec.body ? bodyDef(vrm, part) : null;
  if (body) {
    // 体の点(お尻・背中など): 接触点は、骨の上の点。メッシュの接触は handPoints で合わせる
    const node = vrm.humanoid.getNormalizedBoneNode(body.node);
    if (node) {
      const z = vrm.meta?.metaVersion === "0" && !body.raw ? -1 : 1;
      pointNode = node;
      palmLocal.copy(body.at).setZ(body.at.z * z);
      normalLocal.copy(body.normal).setZ(body.normal.z * z);
    }
  } else if (limb) {
    // 腕の途中(肘・前腕)で触れる: 接触点は、骨の上の点。メッシュの接触は handPoints で合わせる
    const node = vrm.humanoid.getNormalizedBoneNode(`${spec.side}${limb.node}`);
    const child = vrm.humanoid.getNormalizedBoneNode(
      `${spec.side}${limb.child}`,
    );
    if (node && child) {
      pointNode = node;
      palmLocal.copy(child.position).multiplyScalar(
        (limb.t[0] + limb.t[1]) / 2,
      );
      normalLocal.copy(limb.normal);
      normalLocal.z *= vrm.meta?.metaVersion === "0" ? -1 : 1;
      fingerLocal.copy(child.position).normalize();
    }
  } else if (spec.palm) {
    const child = vrm.humanoid.getNormalizedBoneNode(spec.palm.child);
    if (child) {
      palmLocal.copy(child.position).multiplyScalar(
        (HAND_PARTS[part] ?? HAND_PARTS.center).at,
      );
      fingerLocal.copy(child.position).normalize();
    }
    palmLocal.addScaledVector(normalLocal, PALM_DEPTH);
  }
  // 体に当たらないか調べる点(腕の骨に沿った球)。ボーン座標で持つ
  const samples = [];
  if (spec.collide && spec.foot) {
    // 脚の骨に沿った球(太ももの付け根は、腰の判定と重なるので、少し下から)
    const bone = (n) => vrm.humanoid.getNormalizedBoneNode(`${spec.side}${n}`);
    const [upper, lower, foot] = [
      bone("UpperLeg"),
      bone("LowerLeg"),
      bone("Foot"),
    ];
    if (upper && lower && foot) {
      const u = Math.min(
        1.5,
        Math.max(
          0.6,
          (lower.position.length() + foot.position.length()) / 0.85,
        ),
      );
      const add = (node, from, ts, r) => {
        for (const t of ts) {
          samples.push({
            node,
            local: from.clone().multiplyScalar(t),
            r: r * u,
          });
        }
      };
      add(upper, lower.position, [0.6, 0.85], 0.07);
      add(lower, foot.position, [0, 0.5, 0.85], 0.05);
      add(foot, new THREE.Vector3(), [0], 0.045);
      const geo = footGeometry(vrm, spec.side);
      if (geo) add(foot, geo.fwd.clone().multiplyScalar(0.12), [1], 0.035 * u);
      // 足の本体(かかと・足裏・甲)。足首とつま先の球だけでは、足首より下が相手に入っても気づけない
      if (geo) {
        for (const q of spreadPoints(geo.pts, FOOT_BODY_SAMPLES)) {
          samples.push({
            node: foot,
            local: q,
            r: 0,
            tight: true,
            mesh: true,
            noFloor: true,
          }); // メッシュの点そのもの(押し出しと同じ、狭い余白)
        }
      }
    }
  } else if (spec.collide) {
    const bone = (n) => vrm.humanoid.getNormalizedBoneNode(`${spec.side}${n}`);
    const [upper, lower, hand] = [
      bone("UpperArm"),
      bone("LowerArm"),
      bone("Hand"),
    ];
    if (upper && lower && hand) {
      const u = Math.min(
        1.5,
        Math.max(0.6, (lower.position.length() + hand.position.length()) / 0.5),
      );
      const add = (node, from, ts, r) => {
        for (const t of ts) {
          samples.push({
            node,
            local: from.clone().multiplyScalar(t),
            r: r * u,
          });
        }
      };
      add(upper, lower.position, [0.45, 0.8], 0.045);
      add(lower, hand.position, [0], 0.04); // 前腕は手首へ向かって細くなる
      add(lower, hand.position, [0.4], 0.034);
      add(lower, hand.position, [0.75], 0.026);
      add(hand, new THREE.Vector3(), [0], 0.018);
    }
  }
  return {
    name: chainName,
    side: spec.side,
    end,
    palmLocal,
    normalLocal,
    fingerLocal,
    hasPalm: !!spec.palm || !!spec.foot || !!spec.body,
    foot: !!spec.foot,
    softArm: !limb && !spec.foot, // 手で触れるとき(肘・前腕などの部位ではなく)
    samples,
    pointNode,
    skip: new Set(limb?.skip ?? armSkip(spec, part, vrm)), // 触れる部位自身の点は、体の当たり判定から外す
    limbCount: spec.foot ? 5 : 4, // 置いた物を避ける点の数(先頭から。手首から先と足は、面に触れるので除く)
    samplePos: new Float64Array(samples.length * 3),
    handPoints,
    contactNormal: null, // 面に置くとき、面の外向きの法線
    P: new THREE.Vector3(), // 今の先端の点(手のメッシュの接触を含む)
    N: new THREE.Vector3(), // 今の手のひらの向き
    F: new THREE.Vector3(), // 今の指の向き
  };
}

/**
 * 解く対象(関節・未知数・各鎖の先端)を用意する。複数の鎖を同時に解くとき、体幹の関節は共有する。
 * ボーンが足りなければ null。
 * @param {{chain:string, handPoints?:Float32Array|null}[]} goals
 * @param {object[]|null} bodySurface Scene.getBodySurface の結果(体幹が曲がったとき、頭などの当たり判定を追随させるのに使う)
 */
function prepare(vrm, goals, bodySurface = null) {
  const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
  const joints = [];
  const params = [];
  const byBone = new Map();
  const chains = [];
  const hipsNode = vrm.humanoid.getNormalizedBoneNode("hips");
  hipBendState.get(hipsNode)?.legs.forEach((l) => (l.free = false));
  const planted = goals.some((g) => g.planted);
  // 手のひら・指で床に触れるときも、足を水平に保つ(足首が曲がりきらない深さまでしか、腰を落とさない。足が床に沈むと、体ごと持ち上がって、手が床から離れる)
  const onFloor = goals.some((g) =>
    !IK_CHAINS[g.chain].foot && HAND_SURFACE.has(g.part) &&
    g.target?.position.y < floorOf(vrm) + FLOOR_TOUCH
  );
  for (const goal of goals) {
    const spec = specFor(vrm, goal.chain, goal.part);
    let last = null;
    for (const j of spec.joints) {
      const node = vrm.humanoid.getNormalizedBoneNode(j.bone);
      if (!node) {
        if (j.optional) continue; // 肩や上胸は無いモデルもある
        return null;
      }
      last = node;
      const key = j.hipMove ? "hips:move" : j.bone;
      if (byBone.has(key)) continue; // 体幹は、鎖どうしで共有する
      const limit = getBoneLimit(j.bone);
      if ((j.hipBend || j.hipMove) && !captureHipBend(vrm)) continue; // 脚がつながっていないモデルは、腰を使わない
      if ((j.hipBend || j.hipMove) && goal.lockHips) continue; // 腰を固定して解く(触れる脚の目標が、動かない)
      if ((j.hipBend || j.hipMove) && goal.ownBody && spec.foot) continue; // 自分の体に付けた足の目標は、腰を動かしても近づかない(目標ごと動く)
      if (j.hipBend || j.hipMove) {
        hipBendState.get(node).rigidFeet = planted
          ? 1
          : onFloor
          ? FLOOR_FEET_WEIGHT
          : 0;
      }
      if (j.hipMove) {
        // 腰の平行移動: 基準の姿勢からのずれ(m)を未知数にする
        const st = hipBendState.get(node);
        const joint = {
          node,
          order: "XYZ",
          e: st.t.toArray(),
          trunk: true,
          hip: true,
          move: true,
          state: st,
        };
        byBone.set(key, joint);
        joints.push(joint);
        ["x", "y", "z"].forEach((axis, k) => {
          const w = planted ? PLANT_MOVE_AXES[axis] : j.axes[axis];
          if (!w) return;
          let [lo, hi] = HIP_MOVE_RANGE[axis];
          if (spec.body && axis === "y") lo = BODY_HIP_Y_MIN; // 床に座るなど、深く腰を下ろす
          let low = lo * st.len;
          if (axis === "y") {
            // 立ち位置の再計算で、基準の姿勢が少しずつ低くなって、腰が床まで沈み続けないよう、腰の高さの下限を決める
            const baseY = node.getWorldPosition(_v1).y - vrm.scene.position.y -
              st.t.y;
            low = Math.max(
              low,
              Math.min(
                0,
                (spec.body ? BODY_HIP_MIN_HEIGHT : HIP_MIN_HEIGHT) * st.len -
                  baseY,
              ),
            );
          }
          params.push({ joint, k, w, lo: low, hi: hi * st.len });
        });
        // 置いていない足を、前後・外側へ動かす量。足を置く(足裏・かかと・つま先)ときは使わない(置いた足が立ち位置を決める)。
        // 手や、膝・すねなどで触れるときは、届かない・体にめり込むときだけ、必要なぶん使う
        if (!planted && (!spec.foot || limbPart(goal.chain, goal.part))) {
          [0, 1].forEach((li) => {
            const sj = {
              node,
              order: "XYZ",
              e: [st.shift[li * 2], st.shift[li * 2 + 1]],
              trunk: true,
              hip: true,
              move: true,
              shift: li,
              state: st,
            };
            joints.push(sj);
            params.push({
              joint: sj,
              k: 0,
              w: SHIFT_WEIGHT,
              lo: 0,
              hi: SHIFT_OUT * st.len,
            });
            params.push({
              joint: sj,
              k: 1,
              w: SHIFT_WEIGHT,
              lo: -SHIFT_BACK * st.len,
              hi: (spec.body ? BODY_SHIFT_FRONT : SHIFT_FRONT) * st.len,
            });
          });
        }
        continue;
      }
      const joint = {
        node,
        order: limit?.order ?? "XYZ",
        e: [0, 0, 0],
        trunk: BEND_BONES.includes(j.bone),
        hip: !!j.hipBend,
      };
      // 股関節の曲げは、可動域(骨盤の傾き ±20°)ではなく、脚との角度を使う
      joint.e = eulerWithinLimit(
        node.quaternion,
        joint.order,
        j.hipBend ? null : limit,
        flip,
      );
      byBone.set(key, joint);
      joints.push(joint);
      ["x", "y", "z"].forEach((axis, k) => {
        const w = planted && j.hipBend && axis === "x"
          ? PLANT_BEND_WEIGHT
          : j.axes[axis];
        if (!w) return;
        const range = j.range?.[axis] ?? limit?.[axis] ??
          [-Math.PI, Math.PI]; // 可動域はラジアン
        const slack = joint.trunk || joint.hip || j.range ? 0 : limitSlack;
        params.push({
          joint,
          k,
          w,
          lo: range[0] - slack,
          hi: range[1] + slack,
        });
      });
    }
    if (!last) return null;
    if (spec.foot) {
      // 足を目標へ動かす脚は、腰の移動で足首を元の位置に留める計算から外す
      const leg = hipBendState.get(hipsNode)
        ?.legs[spec.side === "left" ? 0 : 1];
      if (leg) leg.free = true;
    }
    const chainEnd = prepareEnd(
      vrm,
      goal.chain,
      last,
      goal.handPoints ?? null,
      goal.part ?? "center",
      spec,
    );
    chainEnd.touch = goal.touch ?? null;
    chainEnd.touching = goal.touching ?? goal.touch ?? null; // 目標を付けている、自分の体の部位(他の腕・脚が、その部位を避けないようにする)
    chainEnd.release = !!goal.release; // 触れる相手の中へ入った点を、外へ押し出す(入ってよい深さをなくす)
    // 指で触れるときは、触れる指の関節も解く。接触は、指の骨についた頂点のうち、いちばん面に近いもので決める
    if (goal.part === "fingers" && goal.fingerPoints) {
      chainEnd.fingerSets = [];
      for (const key of goal.fingers ?? []) {
        const set = goal.fingerPoints[key];
        if (!set) continue;
        chainEnd.fingerSets.push({ key, parts: set, tip: new THREE.Vector3() });
        for (const [name, axes] of FINGER_JOINTS[key]) {
          const bone = `${chainEnd.side}${name}`;
          const node = vrm.humanoid.getNormalizedBoneNode(bone);
          if (!node || byBone.has(bone)) continue;
          const limit = getBoneLimit(bone);
          const joint = {
            node,
            order: limit?.order ?? "XYZ",
            e: [0, 0, 0],
            trunk: false,
          };
          joint.e = eulerWithinLimit(node.quaternion, joint.order, limit, flip);
          byBone.set(bone, joint);
          joints.push(joint);
          ["x", "y", "z"].forEach((axis, k) => {
            const w = axes[axis];
            if (!w) return;
            const range = limit?.[axis] ?? [-Math.PI, Math.PI];
            params.push({ joint, k, w, lo: range[0], hi: range[1] });
          });
        }
      }
      if (!chainEnd.fingerSets.length) chainEnd.fingerSets = null;
      // 触れない指は、面より下に入らないように、一緒に曲げて逃がす
      chainEnd.avoidSets = [];
      for (const key of FINGER_KEYS) {
        const set = goal.fingerPoints[key];
        if (!set || (goal.fingers ?? []).includes(key)) continue;
        chainEnd.avoidSets.push({ key, parts: set, tip: new THREE.Vector3() });
        for (const [name, axes] of FINGER_JOINTS[key]) {
          const bone = `${chainEnd.side}${name}`;
          const node = vrm.humanoid.getNormalizedBoneNode(bone);
          if (!node || byBone.has(bone)) continue;
          const limit = getBoneLimit(bone);
          const joint = {
            node,
            order: limit?.order ?? "XYZ",
            e: [0, 0, 0],
            trunk: false,
          };
          joint.e = eulerWithinLimit(node.quaternion, joint.order, limit, flip);
          byBone.set(bone, joint);
          joints.push(joint);
          ["x", "y", "z"].forEach((axis, k) => {
            const w = axes[axis];
            if (!w) return;
            const range = limit?.[axis] ?? [-Math.PI, Math.PI];
            params.push({
              joint,
              k,
              w: w * AVOID_WEIGHT,
              lo: range[0],
              hi: range[1],
            });
          });
        }
      }
      chainEnd.samplePos = new Float64Array(
        (chainEnd.samples.length + chainEnd.avoidSets.length) * 3,
      );
    }
    if (goal.release && chainEnd.foot) {
      // 足のメッシュの点も、体へ入らないよう調べる(足首・つま先の2点だけでは、足の甲やかかとが入り込むのを見逃す)
      const footNode = vrm.humanoid.getNormalizedBoneNode(
        `${chainEnd.side}Foot`,
      );
      const geo = footNode && footGeometry(vrm, chainEnd.side);
      if (geo) {
        const stride = 3 *
          Math.max(
            1,
            Math.ceil(
              geo.pts.length / 3 / (goal.releasePoints ?? RELEASE_POINTS),
            ),
          );
        for (let i = 0; i < geo.pts.length; i += stride) {
          chainEnd.samples.push({
            node: footNode,
            local: new THREE.Vector3(
              geo.pts[i],
              geo.pts[i + 1],
              geo.pts[i + 2],
            ),
            r: 0,
            mesh: true,
          });
        }
      }
      // すねのメッシュの点も(触れる相手の中へは、足の裏より奥へ入らない)
      const shinNode = vrm.humanoid.getNormalizedBoneNode(
        `${chainEnd.side}LowerLeg`,
      );
      const shin = shinNode
        ? shinPoints(vrm, chainEnd.side, goal.releasePoints ?? RELEASE_POINTS)
        : [];
      for (let i = 0; i < shin.length; i += 3) {
        chainEnd.samples.push({
          node: shinNode,
          local: new THREE.Vector3(shin[i], shin[i + 1], shin[i + 2]),
          r: 0,
          mesh: true,
          allow: RELEASE_TOUCH_SHIN,
        });
      }
      chainEnd.samplePos = new Float64Array(
        (chainEnd.samples.length + (chainEnd.avoidSets?.length ?? 0)) * 3,
      );
    }
    // 腕組みのように、胸より上へ手を置くときだけ、反対の腕に少し入ってよい(膝・お尻では、ほかの解の邪魔になる)
    chainEnd.softArm = chainEnd.softArm &&
      !/(UpperArm|LowerArm|Hand)$/.test(goal.touching ?? "") &&
      goal.target?.position.y >
        hipsNode.getWorldPosition(new THREE.Vector3()).y + SOFT_ARM_HEIGHT;
    chains.push(chainEnd);
  }
  // 体幹の下にあって、解の途中で動く当たり判定のボーン(頭・首・解かない側の腕など)。体幹が曲がったとき、上から順に行列を更新する
  const jointNodes = new Set(joints.map((j) => j.node));
  const refresh = [];
  for (const entry of bodySurface ?? []) {
    const node = entry.node;
    if (!node || jointNodes.has(node)) continue;
    let depth = 0;
    let under = false;
    for (let o = node.parent; o; o = o.parent) {
      depth++;
      if (jointNodes.has(o)) under = true;
    }
    if (under) refresh.push({ node, depth });
  }
  refresh.sort((a, b) => a.depth - b.depth);
  return {
    joints,
    params,
    chains,
    flip,
    refresh: refresh.map((r) => r.node),
    // 骨盤は脚や頭も含むので、「体幹についた目標」の判定には使わない
    trunkNodes: joints.filter((j) => j.trunk && !j.hip).map((j) => j.node),
  };
}

/** 指の頂点のうち、法線 cn の方向にいちばん低い(面にいちばん近い)ものを、f.tip に入れる */
function lowestPoint(f, cn) {
  let low = Infinity;
  for (const { node, pts } of f.parts) {
    const w = node.matrixWorld.elements;
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], y = pts[i + 1], z = pts[i + 2];
      const wx = w[0] * x + w[4] * y + w[8] * z + w[12];
      const wy = w[1] * x + w[5] * y + w[9] * z + w[13];
      const wz = w[2] * x + w[6] * y + w[10] * z + w[14];
      const d = wx * cn.x + wy * cn.y + wz * cn.z;
      if (d < low) {
        low = d;
        f.tip.set(wx, wy, wz);
      }
    }
  }
}

/** 未知数の値から、関節の回転を決めて、各鎖の先端(手のひら)の位置と向き、腕の点の位置を求める */
function forward(ctx) {
  for (const j of ctx.joints) {
    if (j.move) {
      if (j.shift !== undefined) {
        j.state.shift[j.shift * 2] = j.e[0];
        j.state.shift[j.shift * 2 + 1] = j.e[1];
      } else j.state.t.set(j.e[0], j.e[1], j.e[2]); // 腰の平行移動は、続く hips の回転のところで、まとめて反映する
      continue;
    }
    j.node.quaternion.setFromEuler(
      _eul.set(j.e[0] * ctx.flip, j.e[1], j.e[2] * ctx.flip, j.order),
    );
    if (j.hip) syncHipBend(j.node);
    j.node.updateMatrixWorld(false);
  }
  for (const node of ctx.refresh) node.updateMatrixWorld(false);
  for (const c of ctx.chains) {
    c.P.copy(c.palmLocal).applyMatrix4(c.pointNode.matrixWorld);
    c.N.copy(c.normalLocal).transformDirection(c.pointNode.matrixWorld);
    c.F.copy(c.fingerLocal).transformDirection(c.pointNode.matrixWorld);
    c.excess = 0;
    if (c.contactNormal && c.handPoints) {
      // 手のメッシュのうち、面にいちばん近い(法線の逆向きに、いちばん深い)頂点まで、先端の点をずらす。
      // そうすると、先端の点を面に合わせれば、手のひらの実際の表面が面に触れる
      const w = c.pointNode.matrixWorld.elements;
      const pts = c.handPoints;
      const cn = c.contactNormal;
      let m = Infinity;
      for (let i = 0; i < pts.length; i += 3) {
        const x = pts[i], y = pts[i + 1], z = pts[i + 2];
        const wx = w[0] * x + w[4] * y + w[8] * z + w[12] - c.P.x;
        const wy = w[1] * x + w[5] * y + w[9] * z + w[13] - c.P.y;
        const wz = w[2] * x + w[6] * y + w[10] * z + w[14] - c.P.z;
        const d = wx * cn.x + wy * cn.y + wz * cn.z;
        if (d < m) m = d;
      }
      // 手のひらが裏返った姿勢だと、m が極端に大きくなって、位置の誤差をごまかしてしまう。手の厚みの範囲に収める
      if (Number.isFinite(m)) {
        c.P.addScaledVector(
          cn,
          Math.max(-CONTACT_SHIFT_LIMIT, Math.min(CONTACT_SHIFT_LIMIT, m)),
        );
        // 上限を超えた分は、手が面から浮いている(または埋まっている)ことになるので、位置の誤差に足す
        c.excess = Math.max(0, Math.abs(m) - CONTACT_SHIFT_LIMIT);
      }
    }
    if (c.fingerSets && c.cn) {
      // 指ごとに、面にいちばん近い(法線方向にいちばん低い)頂点を、触れる点とする。手の基準点は、その平均
      c.P.set(0, 0, 0);
      for (const f of c.fingerSets) {
        lowestPoint(f, c.cn);
        c.P.add(f.tip);
      }
      c.P.multiplyScalar(1 / c.fingerSets.length);
      c.avoidSets?.forEach((f, j) => {
        lowestPoint(f, c.cn);
        const k = (c.samples.length + j) * 3;
        c.samplePos[k] = f.tip.x;
        c.samplePos[k + 1] = f.tip.y;
        c.samplePos[k + 2] = f.tip.z;
      });
    }
    for (let k = 0; k < c.samples.length; k++) {
      const sm = c.samples[k];
      _v1.copy(sm.local).applyMatrix4(sm.node.matrixWorld);
      c.samplePos[k * 3] = _v1.x;
      c.samplePos[k * 3 + 1] = _v1.y;
      c.samplePos[k * 3 + 2] = _v1.z;
    }
  }
}

/**
 * a を b へ回す回転ベクトル(軸 × 角度)。外積(sin θ)だと、ちょうど裏返った(180°)とき 0 になって、
 * 裏返った姿勢が安定点になってしまうので、実際の角度で測る
 */
function rotationVector(a, b, out) {
  out.crossVectors(a, b);
  const s = out.length();
  const d = a.dot(b);
  if (s < 1e-4) {
    if (d > 0) return out.set(0, 0, 0);
    // 真逆: a に直交する適当な軸のまわりに π
    out.set(1, 0, 0);
    if (Math.abs(a.x) > 0.9) out.set(0, 1, 0);
    return out.cross(a).normalize().multiplyScalar(Math.PI);
  }
  return out.multiplyScalar(Math.atan2(s, d) / s);
}

/** 誤差(位置3 + 向き3)。向きは、手のひらの向きを目標の向きへ回す回転ベクトル */
function residual(c, target, out) {
  out[0] = target.position.x - c.P.x;
  out[1] = target.position.y - c.P.y;
  out[2] = target.position.z - c.P.z;
  if (target.palmNormal) {
    rotationVector(c.N, target.palmNormal, _v1);
    // 指の向きも指定されていれば、手のひらの面内の回転(ロール)も合わせる
    if (target.fingerDir) _v1.add(rotationVector(c.F, target.fingerDir, _v2));
    _v1.multiplyScalar(ROT_WEIGHT * rotScale * (target.rotBoost ?? 1));
    out[3] = _v1.x;
    out[4] = _v1.y;
    out[5] = _v1.z;
  }
}

/** 体の大きさの目安(脚の長さ ÷ 標準の脚の長さ)。距離の定数に掛けて、身長に合わせる */
const _scaleCache = new WeakMap();
function bodyScale(vrm) {
  let v = _scaleCache.get(vrm);
  if (v) return v;
  const h = vrm.humanoid;
  const pos = (n) =>
    h.getNormalizedBoneNode(n)?.getWorldPosition(new THREE.Vector3());
  const a = pos("leftUpperLeg"), b = pos("leftLowerLeg"), c = pos("leftFoot");
  v = a && b && c
    ? (a.distanceTo(b) + b.distanceTo(c)) / STANDARD_LEG_LENGTH
    : 1;
  _scaleCache.set(vrm, v);
  return v;
}

/** 今の姿勢での、手のひらの中心と手のひらの向き(世界座標)。確認用 */
export function getEndPoint(vrm, chainName, part = "center") {
  const ctx = prepare(vrm, [{ chain: chainName, part }]);
  if (!ctx) return null;
  vrm.scene.updateMatrixWorld(true);
  const c = ctx.chains[0];
  c.P.copy(c.palmLocal).applyMatrix4(c.pointNode.matrixWorld);
  c.N.copy(c.normalLocal).transformDirection(c.pointNode.matrixWorld);
  c.F.copy(c.fingerLocal).transformDirection(c.pointNode.matrixWorld);
  return {
    position: c.P.clone(),
    palmNormal: c.N.clone(),
    fingerDir: c.F.clone(),
  };
}

/** 小さな連立方程式 A x = b(A は n×n)をガウスの消去法で解く */
function solveLinear(A, b, n) {
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
    }
    [A[i], A[piv]] = [A[piv], A[i]];
    [b[i], b[piv]] = [b[piv], b[i]];
    const d = A[i][i] || 1e-12;
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / d;
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = b[i];
    for (let c = i + 1; c < n; c++) sum -= A[i][c] * x[c];
    x[i] = sum / (A[i][i] || 1e-12);
  }
  return x;
}

const _r = new Array(6).fill(0);
const _dir = new THREE.Vector3();
const _m = new THREE.Matrix4();
const PENETRATION_REACH = 0.04; // メッシュの点が相手へ入ったとき、表面からこの深さ(m)まで調べる(穴の開いた服のメッシュでも見つけるため)
const COLLISION_MARGIN = 0.0005; // 体の表面から、これだけ余分に離す(m)
// 表面の手前この距離までは「近づかない」拘束だけ効かせる。入ったり出たりで拘束が点いたり消えたりして、ぷるぷるするのを防ぐ
const COLLISION_BAND = 0.012;
// 腕だけで、これより近くまで届かないときに、体幹も曲げる(m)
const TRUNK_REACH_ERROR = 0.01;
// 目標がこの距離より体の表面に近ければ、その部位の上にある、とみなす(m)
const ATTACH_RADIUS = 0.02;
// 目標点を体の部位につけるとき、当たり判定の形(メッシュより少し内側)からこの距離(m)以内なら、その部位の表面とみなす
const ANCHOR_RADIUS = 0.05;
const SKIN_RADIUS = 0.03; // 目標点に近い皮膚の頂点を探す範囲(m)
const SKIN_MIN_WEIGHT = 0.08; // これより弱い骨の引きは、数えない
const _sv = new THREE.Vector3();
const _bm = new THREE.Matrix4();
/**
 * 目標点のそばの皮膚の頂点が、どの骨にどれだけ引かれているか。
 * 膝や肘のように関節のそばの点は、2 本の骨に引かれる。1 本の骨につけると、関節を曲げたとき、点が皮膚から離れて空中に浮く。
 * 1 本の骨だけに引かれる点(または近くに皮膚がない点)は、null を返す。
 */
function skinBlend(vrm, p) {
  const hm = vrm.humanoid;
  const toNode = new Map();
  for (const name of Object.keys(hm.humanBones)) {
    const raw = hm.getRawBoneNode(name);
    const node = hm.getNormalizedBoneNode(name);
    if (raw && node) toNode.set(raw, node);
  }
  const humanNode = (bone) => {
    for (let o = bone; o; o = o.parent) if (toNode.has(o)) return toNode.get(o);
    return null;
  };
  let bestD = SKIN_RADIUS * SKIN_RADIUS;
  let found = null;
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh || !o.visible || !o.skeleton) return;
    const a = o.geometry.attributes;
    if (!a.skinIndex || !a.skinWeight) return;
    o.skeleton.update();
    for (let i = 0, n = a.position.count; i < n; i++) {
      o.getVertexPosition(i, _sv).applyMatrix4(o.matrixWorld);
      const d = _sv.distanceToSquared(p);
      if (d >= bestD) continue;
      bestD = d;
      const w = new Map();
      for (let k = 0; k < 4; k++) {
        const weight = a.skinWeight.getComponent(i, k);
        if (weight < SKIN_MIN_WEIGHT) continue;
        const node = humanNode(
          o.skeleton.bones[a.skinIndex.getComponent(i, k)],
        );
        if (node) w.set(node, (w.get(node) ?? 0) + weight);
      }
      found = w;
    }
  });
  if (!found || found.size < 2) return null;
  let sum = 0;
  for (const v of found.values()) sum += v;
  return [...found].map(([node, v]) => ({ node, w: v / sum }));
}
// 手が目標からこれより遠いときは、先に位置だけで解く(m)
const PRESOLVE_DISTANCE = 0.08;
// 目標が頭や首の上にあるときの、体幹の動かしやすさ(1 が普通、0 で固定)
const ON_TRUNK_WEIGHT = 0;
// 届かないとき、手のひらの向きを合わせる強さをこの倍率に下げて解き直す
const RELAXED_ROT_SCALE = 0.2;
const FOOT_RELAX_ERROR = 0.001; // 足の誤差がこれ(m)より大きければ、向きより位置を優先して解き直す

/**
 * 腕の点が体に入り込んでいる所(深さと、押し出す向き)を集める。
 * 体の当たり判定は、今の(解の途中の)正規化ボーンの行列で動かす。前のフレームの行列を使うと、体幹を曲げたとき
 * 1 フレーム遅れて追いかけ合い、ぷるぷるするため。
 */
/** 腕・脚の部位の名前(その腕・脚に触れているかを調べる用) */
function limbNames(c) {
  return (c.foot
    ? ["UpperLeg", "LowerLeg", "Foot"]
    : ["UpperArm", "LowerArm", "Hand"]).map((n) => `${c.side}${n}`);
}

/**
 * 腕・脚 c が、体の当たり判定(部位ごと)のどれを避けないか。部位ごとに調べると遅いので、まとめて 1 度だけ調べる。
 * own: 自分の腕・脚(避けない)、touched: 触れる相手の部位(入ってよい深さがある)。
 * 他の腕・脚 d が c に触れているときは、d も touched にする(触れられている足が、触れている手から逃げないように)
 */
function collisionFlags(ctx, c, bodySurface) {
  if (c._flags?.src === bodySurface) return c._flags;
  const touchers = ctx.chains.filter((d) =>
    d !== c && d.touching &&
    limbNames(c).some((n) => touchesPart(d.touching, n))
  );
  const own = [], touched = [];
  for (const { name, other } of bodySurface) {
    own.push(!other && isOwnPart(name, c.side, c.foot));
    touched.push(
      !other &&
        ((!!c.touch && touchesPart(c.touch, name)) ||
          touchers.some((d) => isOwnPart(name, d.side, d.foot))),
    );
  }
  return c._flags = { src: bodySurface, own, touched };
}

function findPenetrations(ctx, bodySurface, out) {
  out.length = 0;
  // 指で触れるとき、触れない指が面より下に入っていれば、押し戻す(面の外向き cn の方向へ)
  ctx.chains.forEach((c, ci) => {
    if (!c.cn || !c.plane) return; // 面が決まっていない(解く前の確認など)ときは、何もしない
    c.avoidSets?.forEach((f, j) => {
      const below = _v1.copy(c.plane).sub(f.tip).dot(c.cn) + AVOID_MARGIN;
      if (below > 0) {
        out.push({
          ci,
          k: c.samples.length + j,
          depth: below - COLLISION_MARGIN, // あとで COLLISION_MARGIN が足されるので、引いておく
          dx: c.cn.x,
          dy: c.cn.y,
          dz: c.cn.z,
        });
      }
    });
  });
  // 床の下へ、腕や脚が潜り込まないようにする(膝・すねを床に付けるとき、足が床を突き抜けて姿勢が定まらなくなるのを防ぐ)
  if (bodySurface?.floorY !== undefined) {
    const floorY = bodySurface.floorY;
    ctx.chains.forEach((c, ci) => {
      for (let k = 0; k < c.samples.length; k++) {
        if (c.skip?.has(k) || c.samples[k].noFloor) continue; // 触れさせる部位は、床に付けたい(足の本体の点は、足裏が床に付く)
        const depth = floorY - (c.samplePos[k * 3 + 1] - c.samples[k].r * 0.5);
        if (depth > 0) {
          // あとで COLLISION_MARGIN が足されるので、引いておく(床は、余白なしで押し返す)
          out.push({
            ci,
            k,
            depth: depth - COLLISION_MARGIN,
            dx: 0,
            dy: 1,
            dz: 0,
          });
        }
      }
    });
  }
  // 置いた物(球で敷き詰めた表面)の中を、腕や脚が通り抜けないようにする
  if (bodySurface?.grids?.length) {
    ctx.chains.forEach((c, ci) => {
      for (let k = 0; k < Math.min(c.limbCount ?? 0, c.samples.length); k++) {
        if (c.skip?.has(k)) continue;
        const x = c.samplePos[k * 3],
          y = c.samplePos[k * 3 + 1],
          z = c.samplePos[k * 3 + 2];
        const rr = c.samples[k].r + COLLISION_BAND;
        for (const g of bodySurface.grids) {
          const h = g.deepest(x, y, z, rr);
          if (h) {
            out.push({
              ci,
              k,
              depth: h.depth - COLLISION_BAND,
              dx: h.dx,
              dy: h.dy,
              dz: h.dz,
            });
          }
        }
      }
    });
  }
  if (!bodySurface?.length) return;
  const mats = bodySurface.map((e) =>
    e.node && e.offset
      ? new THREE.Matrix4().multiplyMatrices(e.node.matrixWorld, e.offset)
      : e.bone.matrixWorld
  );
  ctx.chains.forEach((c, ci) => {
    const flags = collisionFlags(ctx, c, bodySurface);
    for (let k = 0; k < c.samples.length; k++) {
      if (c.skip?.has(k)) continue;
      _v1.set(
        c.samplePos[k * 3],
        c.samplePos[k * 3 + 1],
        c.samplePos[k * 3 + 2],
      );
      let depth = 0;
      let dx = 0, dy = 0, dz = 0;
      const tight = c.release || c.samples[k].tight;
      const bd = tight ? RELEASE_BAND : COLLISION_BAND; // 押し出すときは、メッシュの点そのものを、少しの余白で外へ出す
      bodySurface.forEach(({ shape }, i) => {
        if (flags.own[i]) return;
        // 触れる相手の部位は、面に触れる程度(TOUCH_PENETRATION)までは入ってよい。それより奥へ突き抜けるのは避ける
        const touched = flags.touched[i];
        let r = shape.calculateCollision(
          mats[i],
          _v1,
          touched ? 0 : c.samples[k].r + bd,
          _dir,
          c.release && c.samples[k].mesh ? PENETRATION_REACH : 0, // 深く入った点を探すのは、押し出して確かめるときだけ(通常の解では遅くなる)
        );
        // 反対の腕は、服がつぶれる程度には、入ってよい(腕組みで、手が反対の肩へ届かなくなるのを防ぐ)
        if (c.softArm && !touched && ARM_SHAPE.test(bodySurface[i].name)) {
          r += OTHER_ARM_SOFT;
        }
        if (touched) {
          r += (tight
            ? (c.samples[k].allow ?? RELEASE_TOUCH)
            : TOUCH_PENETRATION) - bd;
        }
        if (r < 0 && -r > depth) {
          depth = -r;
          dx = _dir.x;
          dy = _dir.y;
          dz = _dir.z;
        }
      });
      // depth: 表面に入り込んでいる量(m)。帯の中で入っていなければ負
      if (depth > 0) {
        out.push({ ci, k, depth: depth - bd, dx, dy, dz });
      }
    }
  });
}

/** 目標の点が、頭か首の表面にあるか(体幹を曲げると、頭ごと目標から逃げてしまう) */
function isOnTrunkPart(ctx, targets, bodySurface) {
  if (!bodySurface?.length || !ctx.trunkNodes.length) return false;
  const trunk = new Set(ctx.trunkNodes);
  const underTrunk = (node) => {
    for (let o = node; o; o = o.parent) if (trunk.has(o)) return true;
    return false;
  };
  return targets.some((t) =>
    bodySurface.some(({ name, node, offset, shape }) => {
      if (name !== "head" && name !== "neck") return false;
      if (!node || !offset || !underTrunk(node)) return false;
      _m.multiplyMatrices(node.matrixWorld, offset);
      return shape.calculateCollision(_m, t.position, ATTACH_RADIUS, _dir) < 0;
    })
  );
}

const _hits = [];

/**
 * 複数の手足を同時に、目標に近づける。体幹の関節は共有するので、両手を同時に置いても、互いに引っ張り合わない。
 * ボーンは正規化済み(vrm.humanoid.getNormalizedBoneNode)の回転を書き換える。
 * @param {object} vrm
 * @param {{chain:string, handPoints?:Float32Array|null, target:{position: THREE.Vector3, palmNormal?: THREE.Vector3|null, fingerDir?: THREE.Vector3|null}}[]} goals
 *   chain は IK_CHAINS のキー。
 *   target.palmNormal は、手のひらを向けたい世界座標の方向(面に置くなら、面の外向きの法線の逆)。
 *   target.fingerDir は、指(手首から指の付け根)を向けたい方向(palmNormal に直交させておく)。省略すれば、ロールは自由。
 *   handPoints は collectHandPoints の結果。あれば、手のメッシュが面に触れるように合わせる。
 * @param {{name:string, bone:THREE.Object3D, node?:THREE.Object3D, offset?:THREE.Matrix4, shape:object}[]} [bodySurface]
 *   体の表面の当たり判定(ボーンごと)。腕が体を突き抜けないようにする
 * @returns {{posErr:number, cost:number, effort:number}[]|null} 鎖ごとの結果(残った位置の誤差 m、位置・向き・入り込みをまとめた損失、関節を動かした量 rad)
 */
function solveCore(vrm, goals, bodySurface) {
  const ctx = prepare(vrm, goals, bodySurface);
  if (!ctx) return null;
  const ts = goals.map((g, i) => {
    const c = ctx.chains[i];
    const withRot = !!(g.target.palmNormal && c.hasPalm);
    if (withRot && g.handPoints) {
      c.contactNormal = g.target.palmNormal.clone().negate();
    }
    if (c.fingerSets) {
      c.cn = g.target.surfaceNormal ?? null;
      c.plane = g.target.position;
    }
    if (!c.cn) c.fingerSets = null;
    return {
      position: g.target.position,
      palmNormal: withRot ? g.target.palmNormal : null,
      fingerDir: withRot ? g.target.fingerDir ?? null : null,
      rows: withRot ? 6 : 3,
      rotBoost: g.target.rotBoost,
      extra: c.fingerSets?.length ?? 0, // 指の先ごとに、面に乗せる行を 1 つ足す
    };
  });
  const baseOffset = [];
  let baseRows = 0;
  for (const t of ts) {
    baseOffset.push(baseRows);
    baseRows += t.rows + t.extra;
  }
  const { params } = ctx;
  const hipSt = ctx.joints.find((j) => j.move)?.state ?? null; // 腰を動かせるとき、足が浮かないかも見る
  const legRows = hipSt ? hipSt.legs.length : 0;
  const overOf = () => hipSt ? hipSt.legs.reduce((m, l) => m + l.over, 0) : 0;
  // 腰を曲げる・しゃがむときに、太ももや膝が、自分の胴(spine・chest・upperChest)にめり込まないかも見る
  const trunkShapes = hipSt
    ? (bodySurface ?? []).filter((e) => !e.other && SELF_TRUNK.includes(e.name))
    : [];
  const selfRows = trunkShapes.length ? hipSt.legs.length : 0;
  const selfDepth = new Float64Array(selfRows);
  // 入力(胴の形の行列と、脚の測る点)が前回と同じなら、前回の結果を使う。
  // 腕の関節を動かして誤差を測るときは、胴も脚も動かないので、ほとんどの呼び出しで衝突を測らずに済む
  let selfKey = null;
  let selfSum = 0;
  const selfDepths = new Float64Array(selfRows);
  const selfOf = () => {
    if (!selfRows) return 0;
    const u = Math.min(1.5, Math.max(0.6, hipSt.len / 0.82));
    const mats = trunkShapes.map((e) =>
      e.node && e.offset
        ? new THREE.Matrix4().multiplyMatrices(e.node.matrixWorld, e.offset)
        : e.bone.matrixWorld
    );
    const samples = [];
    const key = [u];
    for (const m of mats) for (let q = 0; q < 16; q++) key.push(m.elements[q]);
    for (let i = 0; i < selfRows; i++) {
      const leg = hipSt.legs[i];
      for (const [a, b, t, r] of SELF_LEG_SAMPLES) {
        const nodeA = leg[a], nodeB = b && leg[b];
        const p = nodeA.getWorldPosition(new THREE.Vector3());
        if (nodeB) p.lerp(nodeB.getWorldPosition(_v3), t);
        samples.push([i, p, r]);
        key.push(p.x, p.y, p.z);
      }
    }
    if (
      selfKey && selfKey.length === key.length &&
      key.every((v, i) => v === selfKey[i])
    ) {
      selfDepth.set(selfDepths);
      return selfSum;
    }
    selfDepth.fill(0);
    for (const [i, p, r] of samples) {
      trunkShapes.forEach(({ shape }, k) => {
        const d = shape.calculateCollision(mats[k], p, r * u, _dir);
        if (d < 0) selfDepth[i] = Math.max(selfDepth[i], -d);
      });
    }
    let sum = 0;
    for (let i = 0; i < selfRows; i++) sum += selfDepth[i];
    selfKey = key;
    selfSum = sum;
    selfDepths.set(selfDepth);
    return sum;
  };
  const n = params.length;
  const initial = params.map((p) => p.joint.e[p.k]);
  const pinned = new Array(n).fill(false);
  const nC = ctx.chains.length;
  const snapshotOut = () =>
    ctx.chains.map((c) => ({
      P: c.P.clone(),
      N: c.N.clone(),
      F: c.F.clone(),
      S: Float64Array.from(c.samplePos),
      T: c.fingerSets?.map((f) => f.tip.clone()),
    }));

  const cw = ctx.chains.some((c) => c.release)
    ? RELEASE_WEIGHT
    : COLLISION_WEIGHT; // 押し出すときは、位置より突き抜けを重く見る
  /** 鎖ごとの誤差と、全体の損失 */
  const evaluate = () => {
    const per = ts.map((t, i) => {
      residual(ctx.chains[i], t, _r);
      let posErr = Math.hypot(_r[0], _r[1], _r[2]) + ctx.chains[i].excess;
      const rotErr = t.rows === 6
        ? Math.hypot(_r[3], _r[4], _r[5]) /
          (ROT_WEIGHT * rotScale * (t.rotBoost ?? 1))
        : 0;
      const r = _r.slice(0, t.rows);
      // 指の先を、面(目標の点を通る、法線 cn の平面)に乗せる
      ctx.chains[i].fingerSets?.forEach((f) => {
        const g = _v1.copy(f.tip).sub(t.position).dot(ctx.chains[i].cn);
        r.push(-g);
        posErr += Math.abs(g);
      });
      return { posErr, rotErr, r, boost: t.rotBoost ?? 1 };
    });
    findPenetrations(ctx, bodySurface, _hits);
    const maxDepth = _hits.reduce((m, h) => Math.max(m, h.depth), 0); // 入り込みの最大(帯の中は 0)
    return { per, maxDepth, over: overOf(), self: selfOf() };
  };
  const costOf = ({ per, maxDepth, over, self = 0 }) =>
    per.reduce(
      (sum, p) => sum + p.posErr + p.rotErr * ROT_WEIGHT * p.boost,
      0,
    ) +
    maxDepth * cw + over * LEG_REACH_WEIGHT + self * SELF_WEIGHT;

  // 足を残して届かせる目標は、動かす量が大きいので、悪くなる一歩を捨てる解き方を使う
  if (goals.some((g) => g.planted)) {
    return solvePlanted(ctx, {
      ts,
      params,
      hipSt,
      evaluate,
      selfOf,
      selfDepth,
      snapshotOut,
    });
  }

  // 一番よかった姿勢にそろえるまでを 1 回の解として、体幹を固定した解 → 届かなければ体幹も使った解、の順に行う。
  // 腕だけで届くのに体幹まで曲げると、頭などが動いてしまうため
  const run = () => {
    pinned.fill(false);
    let lastCost = Infinity;
    let stalled = 0;
    // 一番よかった姿勢を覚えておき、最後にそこへ戻す(悪くなる方向へ動いたまま止まって、ぷるぷるするのを防ぐ)
    let best = { cost: Infinity, e: null };
    const snapshot = () => ctx.joints.map((j) => j.e.slice());
    for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
      forward(ctx);
      const ev = evaluate();
      if (
        ev.per.every((p) =>
          p.posErr < POS_TOLERANCE && p.rotErr < ROT_TOLERANCE
        ) && ev.maxDepth < 1e-3 && ev.over < 1e-3 && ev.self < 1e-3
      ) break;
      const cost = costOf(ev);
      if (cost < best.cost) best = { cost, e: snapshot() };
      stalled = cost > lastCost * 0.99 ? stalled + 1 : 0;
      if (stalled >= STALL_LIMIT) break;
      lastCost = cost;

      const hits = _hits.slice();
      const rows = baseRows + hits.length + legRows + selfRows;
      const rhs = new Array(rows).fill(0);
      const legRow = baseRows + hits.length; // 足が浮く分の行(あれば)
      const selfRow = legRow + legRows; // 太ももや膝が、自分の胴にめり込む分の行(あれば)
      for (let i = 0; i < legRows; i++) {
        rhs[legRow + i] = hipSt.legs[i].over * LEG_REACH_WEIGHT;
      }
      for (let i = 0; i < selfRows; i++) {
        rhs[selfRow + i] = selfDepth[i] * SELF_WEIGHT;
      }
      const baseOver = hipSt?.legs.map((l) => l.over);
      const baseSelf = Array.from(selfDepth);
      ev.per.forEach((p, i) =>
        p.r.forEach((v, k) => (rhs[baseOffset[i] + k] = v))
      );
      hits.forEach((
        h,
        i,
      ) => (rhs[baseRows + i] = Math.max(0, h.depth + COLLISION_MARGIN) *
        cw)
      );

      // ヤコビ行列(rows × n): 各未知数を少し動かしたときの、位置・向き・腕の点の変化(数値微分)
      const base = snapshotOut();
      const J = Array.from({ length: rows }, () => new Array(n).fill(0));
      for (let c = 0; c < n; c++) {
        if (pinned[c]) continue;
        const p = params[c];
        const old = p.joint.e[p.k];
        p.joint.e[p.k] = old + FD_DELTA;
        forward(ctx);
        p.joint.e[p.k] = old;
        for (let i = 0; i < legRows; i++) {
          J[legRow + i][c] = (hipSt.legs[i].over - baseOver[i]) *
            LEG_REACH_WEIGHT / FD_DELTA;
        }
        if (selfRows) {
          selfOf();
          for (let i = 0; i < selfRows; i++) {
            J[selfRow + i][c] = (selfDepth[i] - baseSelf[i]) * SELF_WEIGHT /
              FD_DELTA;
          }
          baseSelf.forEach((v, i) => (selfDepth[i] = v)); // 次の未知数のために、元の値に戻す
        }
        for (let i = 0; i < nC; i++) {
          const ch = ctx.chains[i], b = base[i], o = baseOffset[i];
          J[o][c] = (ch.P.x - b.P.x) / FD_DELTA;
          J[o + 1][c] = (ch.P.y - b.P.y) / FD_DELTA;
          J[o + 2][c] = (ch.P.z - b.P.z) / FD_DELTA;
          ch.fingerSets?.forEach((f, fi) => {
            J[o + ts[i].rows + fi][c] =
              _v1.copy(f.tip).sub(b.T[fi]).dot(ch.cn) /
              FD_DELTA;
          });
          if (ts[i].rows === 6) {
            // 向きの変化は、手のひらの向き N の変化 dN から、N × dN(N に直交する回転ベクトル)で表す
            _v1.copy(ch.N).sub(b.N);
            _v2.crossVectors(b.N, _v1);
            if (ts[i].fingerDir) {
              _v1.copy(ch.F).sub(b.F);
              _v2.add(_v3.crossVectors(b.F, _v1));
            }
            _v2.multiplyScalar(
              ROT_WEIGHT * rotScale * (ts[i].rotBoost ?? 1) / FD_DELTA,
            );
            J[o + 3][c] = _v2.x;
            J[o + 4][c] = _v2.y;
            J[o + 5][c] = _v2.z;
          }
        }
        // 衝突は腕の関節だけで避ける。体幹を曲げて頭などごと逃げると、頭の上に手を置けなくなる
        if (!p.joint.trunk) {
          hits.forEach((h, i) => {
            const k = h.k * 3;
            const ch = ctx.chains[h.ci], b = base[h.ci];
            J[baseRows + i][c] = ((ch.samplePos[k] - b.S[k]) * h.dx +
              (ch.samplePos[k + 1] - b.S[k + 1]) * h.dy +
              (ch.samplePos[k + 2] - b.S[k + 2]) * h.dz) *
              cw / FD_DELTA;
          });
        }
      }

      // 減衰最小二乗: dθ = W Jᵀ (J W Jᵀ + λ²I)⁻¹ r 。可動域の端で外へ向かう未知数は固定して、解き直す
      let step = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const A = Array.from(
          { length: rows },
          (_, i) =>
            Array.from({ length: rows }, (_, k) => {
              let sum = i === k ? DAMPING * DAMPING : 0;
              for (let c = 0; c < n; c++) {
                if (!pinned[c]) sum += J[i][c] * params[c].w * J[k][c];
              }
              return sum;
            }),
        );
        const y = solveLinear(A, rhs.slice(), rows);
        step = params.map((p, c) => {
          if (pinned[c]) return 0;
          let sum = 0;
          for (let i = 0; i < rows; i++) sum += J[i][c] * y[i];
          return Math.max(-MAX_STEP, Math.min(MAX_STEP, sum * p.w));
        });
        let newlyPinned = false;
        params.forEach((p, c) => {
          if (pinned[c]) return;
          const v = p.joint.e[p.k] + step[c];
          if ((v < p.lo && step[c] < 0) || (v > p.hi && step[c] > 0)) {
            pinned[c] = true;
            newlyPinned = true;
          }
        });
        if (!newlyPinned) break;
      }
      params.forEach((p, c) => {
        const v = p.joint.e[p.k] + step[c];
        p.joint.e[p.k] = Math.max(p.lo, Math.min(p.hi, v));
      });
    }
    // 最後の更新後の姿勢も評価して、一番よかった姿勢にそろえる
    forward(ctx);
    let ev = evaluate();
    let cost = costOf(ev);
    if (best.e && best.cost < cost) {
      ctx.joints.forEach((j, i) => (j.e = best.e[i]));
      forward(ctx);
      ev = evaluate();
      cost = best.cost;
    }
    return { ev, cost };
  };
  // 目標が頭や首の上にあるときは、体幹を曲げても届きやすくならず、頭ごと目標から逃げてしまうので、体幹は動かさない
  // それ以外の目標では、体幹も普通に使う(体幹を固定した段を挟むと、計算が倍になる)
  let ev, cost;
  const reachError = goals.some((g) => IK_CHAINS[g.chain].foot)
    ? FOOT_RELAX_ERROR * 2
    : TRUNK_REACH_ERROR;
  if (goals.some((g) => g.lockTrunk) || isOnTrunkPart(ctx, ts, bodySurface)) {
    const trunkW = params.map((p) => p.w);
    params.forEach((p) => {
      if (p.joint.trunk) p.w = 0;
    });
    ({ ev, cost } = run());
    if (ev.per.some((p) => p.posErr > TRUNK_REACH_ERROR)) {
      params.forEach((
        p,
        i,
      ) => (p.w = trunkW[i] * (p.joint.trunk ? ON_TRUNK_WEIGHT : 1)));
      ({ ev, cost } = run());
    }
  } else if (goals.some((g) => g.release)) {
    // 押し出しは、いまの姿勢(腰の曲げ・しゃがみを含む)から、少しだけ動かす。腰を戻して解き直すと、別の姿勢へ飛ぶ
    ({ ev, cost } = run());
  } else {
    // 腰の動き: 腕や背骨で届くなら、腰は使わない。届かなければ、まず前屈だけ使い、それでも届かなければ、しゃがみも使う。
    // 各段は「前の段で届かなかったときだけ」進み、戻るときは条件を厳しくして(ヒステリシス)、境目で行ったり来たりしないようにする
    const bendParams = params.filter((p) => p.joint.hip && !p.joint.move);
    const moveParams = params.filter((p) => p.joint.move);
    if (bendParams.length || moveParams.length) {
      const hipParams = [...bendParams, ...moveParams];
      const hipW = hipParams.map((p) => p.w);
      const saved = ctx.joints.map((j) => j.e.slice());
      const bent = bendParams.some((p) => p.joint.e[p.k] > HIP_BENT_MIN);
      const squatting = moveParams.some((p) =>
        p.joint.shift === undefined && Math.abs(p.joint.e[p.k]) > HIP_MOVE_MIN
      );
      const rest = (ps) =>
        ps.forEach((p) => {
          p.w = 0;
          p.joint.e[p.k] = Math.max(p.lo, Math.min(p.hi, 0));
        });
      const reached = (limit) => ev.per.every((p) => p.posErr <= limit);
      // いまの姿勢(腰を曲げたまま)での誤差。腰を戻す条件は、これより少し悪いだけ、まで許す
      // (接触のように、元々 2 mm より大きく残る目標でも、戻せなくなって曲げっぱなしになるのを防ぐ)
      forward(ctx);
      const curErr = Math.max(...evaluate().per.map((p) => p.posErr));
      // (目標を大きく動かした直後は、今の姿勢の誤差が大きいだけなので、上限を設ける。上限がないと、腰を下げたまま戻れなくなる)
      const release = HIP_RELEASE_ERROR + Math.min(curErr, HIP_RELEASE_CAP);
      const back = () => {
        ctx.joints.forEach((j, i) => j.e.splice(0, 3, ...saved[i]));
        hipParams.forEach((p, i) => (p.w = hipW[i]));
      };
      rest(hipParams); // 1. 腰を使わない
      ({ ev, cost } = run());
      if (!reached(bent || squatting ? release : reachError)) {
        back();
        rest(moveParams); // 2. 前屈だけ使う
        ({ ev, cost } = run());
        if (!reached(squatting ? release : reachError)) {
          // 2 までの解(いちばんよかった姿勢)。しゃがんだ解が、これより良くなければ、これを採る
          const prev = { cost, e: ctx.joints.map((j) => j.e.slice()) };
          back(); // 3. しゃがみも使う
          if (goals.some((g) => IK_CHAINS[g.chain].foot)) {
            // 足は、腰を下げる量で姿勢が大きく変わり、一度の更新で行き過ぎやすい。腰の高さをいくつか変えて始め、いちばんよい解を採る
            const start = ctx.joints.map((j) => j.e.slice());
            const mp = moveParams[0];
            // 今の姿勢より良くならなければ、今の姿勢のまま(届かないときに、毎回違う姿勢へ飛んでぷるぷるするのを防ぐ)
            let bestRun = prev;
            const starts = goals.some((g) => limbPart(g.chain, g.part))
              ? LIMB_SQUAT_STARTS
              : FOOT_SQUAT_STARTS;
            for (const f of starts) {
              ctx.joints.forEach((j, i) => j.e.splice(0, 3, ...start[i]));
              mp.joint.e[mp.k] = Math.max(mp.lo, -f * mp.joint.state.len);
              const r = run();
              if (r.cost < bestRun.cost - 1e-4) {
                bestRun = {
                  cost: r.cost,
                  e: ctx.joints.map((j) => j.e.slice()),
                };
              }
              if (reached(reachError)) break;
            }
            ctx.joints.forEach((j, i) => j.e.splice(0, 3, ...bestRun.e[i]));
            forward(ctx);
            ev = evaluate();
            cost = bestRun.cost;
          } else {
            ({ ev, cost } = run());
            // しゃがみだけで解いた姿勢と、前屈の解にしゃがみを足した姿勢を比べて、良いほうを採る
            // (腰を曲げずにしゃがむと、足首の可動域のせいで床の低い所へ届かない。前屈を捨てると、そちらへ行けない)
            if (!reached(reachError)) {
              const squat = { cost, e: ctx.joints.map((j) => j.e.slice()) };
              ctx.joints.forEach((j, i) => j.e.splice(0, 3, ...prev.e[i]));
              const r = run();
              if (r.cost < squat.cost - 1e-4) {
                ({ ev, cost } = r);
              } else {
                ctx.joints.forEach((j, i) => j.e.splice(0, 3, ...squat.e[i]));
                forward(ctx);
                ev = evaluate();
                cost = squat.cost;
              }
            }
          }
        }
      }
    } else {
      ({ ev, cost } = run());
    }
  }
  // 足は、浮いたり埋まったりが目立つので、手より厳しく位置を優先する
  const relaxError = goals.some((g) => IK_CHAINS[g.chain].foot)
    ? FOOT_RELAX_ERROR
    : TRUNK_REACH_ERROR;
  // それでも届かないときは、手のひらの向きの優先度を下げて、位置を優先する(向きが少しずれても、手が目標の近くへ行く方がよい)
  if (
    !globalThis.__noRelax && ts.some((t) => t.rows === 6) &&
    ev.per.some((p) => p.posErr > relaxError)
  ) {
    rotScale = RELAXED_ROT_SCALE;
    try {
      ({ ev, cost } = run());
    } finally {
      rotScale = 1;
    }
  }
  const effort = params.reduce(
    (sum, p, i) => sum + Math.abs(p.joint.e[p.k] - initial[i]),
    0,
  ); // 関節を動かした量(rad)
  return ev.per.map((p) => ({
    posErr: p.posErr,
    cost: p.posErr + p.rotErr * ROT_WEIGHT + ev.maxDepth,
    rotErr: p.rotErr,
    boostedCost: p.posErr + p.rotErr * ROT_WEIGHT * p.boost + ev.maxDepth,
    totalCost: cost,
    depth: ev.maxDepth, // 体への入り込みの最大(m)
    effort,
  }));
}

/**
 * 足を残して届かせる目標の解き方(Levenberg-Marquardt 法)。立った姿勢から深い前屈・しゃがみまで大きく動かすので、
 * 一歩ごとに損失を確かめ、良くなった一歩だけを採って、悪くなれば減衰を強めてやり直す。返り値は solveCore と同じ
 */
function solvePlanted(
  ctx,
  { ts, params, hipSt, evaluate, selfOf, selfDepth, snapshotOut },
) {
  const n = params.length;
  const nC = ctx.chains.length;
  const legs = hipSt?.legs ?? [];
  const read = () => params.map((p) => p.joint.e[p.k]);
  const write = (x) => {
    params.forEach((p, i) => (p.joint.e[p.k] = x[i]));
    forward(ctx);
  };
  const initial = read();
  /** 今の姿勢の、行ごとの「変えたい量」r と損失(2 乗和) */
  const measure = () => {
    const ev = evaluate();
    const hits = _hits.slice();
    const self = Array.from(selfDepth);
    const over = legs.map((l) => l.over);
    const r = [];
    ts.forEach((t, i) => {
      residual(ctx.chains[i], t, _r);
      r.push(_r[0], _r[1], _r[2]);
      if (t.rows === 6) {
        r.push(
          _r[3] * PLANT_ROT_SCALE,
          _r[4] * PLANT_ROT_SCALE,
          _r[5] * PLANT_ROT_SCALE,
        );
      }
    });
    for (const h of hits) r.push(Math.max(0, h.depth + COLLISION_MARGIN));
    for (const v of over) r.push(-v * PLANT_LEG_WEIGHT);
    for (const v of self) r.push(-v);
    return { ev, hits, self, over, r, loss: r.reduce((a, v) => a + v * v, 0) };
  };
  forward(ctx);
  let x = read();
  let cur = measure();
  let lambda = 1e-3;
  for (let iter = 0; iter < PLANT_ITERATIONS && lambda < 10; iter++) {
    if (
      cur.ev.per.every((p) => p.posErr < POS_TOLERANCE) &&
      cur.ev.maxDepth < 1e-3
    ) break;
    const base = snapshotOut();
    const J = cur.r.map(() => new Array(n).fill(0));
    for (let c = 0; c < n; c++) {
      const p = params[c];
      p.joint.e[p.k] = x[c] + FD_DELTA;
      forward(ctx);
      let row = 0;
      for (let i = 0; i < nC; i++) {
        const ch = ctx.chains[i], b = base[i];
        J[row][c] = (ch.P.x - b.P.x) / FD_DELTA;
        J[row + 1][c] = (ch.P.y - b.P.y) / FD_DELTA;
        J[row + 2][c] = (ch.P.z - b.P.z) / FD_DELTA;
        row += 3;
        if (ts[i].rows !== 6) continue;
        _v2.crossVectors(b.N, _v1.copy(ch.N).sub(b.N));
        if (ts[i].fingerDir) {
          _v2.add(_v3.crossVectors(b.F, _v1.copy(ch.F).sub(b.F)));
        }
        _v2.multiplyScalar(ROT_WEIGHT * PLANT_ROT_SCALE / FD_DELTA);
        J[row][c] = _v2.x;
        J[row + 1][c] = _v2.y;
        J[row + 2][c] = _v2.z;
        row += 3;
      }
      for (const h of cur.hits) {
        const k = h.k * 3, ch = ctx.chains[h.ci], b = base[h.ci];
        J[row++][c] = ((ch.samplePos[k] - b.S[k]) * h.dx +
          (ch.samplePos[k + 1] - b.S[k + 1]) * h.dy +
          (ch.samplePos[k + 2] - b.S[k + 2]) * h.dz) / FD_DELTA;
      }
      legs.forEach((
        l,
        i,
      ) => (J[row++][c] = (l.over - cur.over[i]) * PLANT_LEG_WEIGHT /
        FD_DELTA)
      );
      if (cur.self.length) {
        selfOf();
        cur.self.forEach((
          v,
          i,
        ) => (J[row++][c] = (selfDepth[i] - v) / FD_DELTA));
      }
      p.joint.e[p.k] = x[c];
    }
    // (JᵀJ + λD) dx = Jᵀr 。D は、動かしにくい関節ほど大きくする
    let accepted = false;
    while (!accepted && lambda < 10) {
      const A = Array.from(
        { length: n },
        (_, a) =>
          Array.from({ length: n }, (_, b) => {
            let sum = a === b
              ? lambda / Math.max(0.05, Math.min(1, params[a].w))
              : 0;
            for (let i = 0; i < J.length; i++) sum += J[i][a] * J[i][b];
            return sum;
          }),
      );
      const g = Array.from(
        { length: n },
        (_, a) => J.reduce((s, row, i) => s + row[a] * cur.r[i], 0),
      );
      const step = solveLinear(A, g, n);
      const next = x.map((v, i) =>
        Math.max(
          params[i].lo,
          Math.min(
            params[i].hi,
            v + Math.max(-MAX_STEP, Math.min(MAX_STEP, step[i])),
          ),
        )
      );
      write(next);
      const m = measure();
      if (m.loss < cur.loss * 0.999) {
        x = next;
        cur = m;
        lambda = Math.max(1e-5, lambda * 0.3);
        accepted = true;
      } else {
        lambda *= 6;
      }
    }
  }
  write(x);
  const ev = evaluate();
  const effort = x.reduce((sum, v, i) => sum + Math.abs(v - initial[i]), 0);
  return ev.per.map((p) => ({
    posErr: p.posErr,
    cost: p.posErr + p.rotErr * ROT_WEIGHT + ev.maxDepth,
    rotErr: p.rotErr,
    boostedCost: p.posErr + p.rotErr * ROT_WEIGHT * p.boost + ev.maxDepth,
    totalCost: p.posErr + p.rotErr * ROT_WEIGHT + ev.maxDepth,
    depth: ev.maxDepth,
    effort,
  }));
}

/** 複数の手足を同時に解く(体幹は共有)。引数と返り値は solveCore と同じ */
export function solveChains(
  vrm,
  goals,
  bodySurface = null,
  { presolve = true } = {},
) {
  const probe = presolve && goals.some((g) => g.target.palmNormal) &&
      !goals.some((g) => g.planted)
    ? prepare(vrm, goals, bodySurface)
    : null;
  if (!probe) return solveCore(vrm, goals, bodySurface);
  forward(probe);
  const far = goals.some((g, i) =>
    probe.chains[i].P.distanceTo(g.target.position) > PRESOLVE_DISTANCE
  );
  if (!far) return solveCore(vrm, goals, bodySurface);
  // 目標まで遠いとき、初期姿勢から向きまで一度に合わせると、局所解(腕がよじれた姿勢)にはまることがある。
  // そこで、「そのまま解く」と「先に向きを無視して位置だけで解いてから、向きも合わせる」の両方を試し、損失の小さいほうを採る
  const nodes = [...new Set(probe.joints.map((j) => j.node))];
  const initial = nodes.map((n) => n.quaternion.clone());
  const initialHip = hipOffset(vrm);
  const direct = solveCore(vrm, goals, bodySurface);
  const directPose = nodes.map((n) => n.quaternion.clone());
  const directHip = hipOffset(vrm);
  nodes.forEach((n, i) => n.quaternion.copy(initial[i]));
  settleHipBend(vrm, initialHip);
  vrm.scene.updateMatrixWorld(true);
  solveCore(
    vrm,
    goals.map((g) => ({ ...g, target: { position: g.target.position } })),
    bodySurface,
  );
  const staged = solveCore(vrm, goals, bodySurface);
  if (staged && direct && staged[0].totalCost >= direct[0].totalCost) {
    nodes.forEach((n, i) => n.quaternion.copy(directPose[i]));
    settleHipBend(vrm, directHip);
    vrm.scene.updateMatrixWorld(true);
    return direct;
  }
  return staged ?? direct;
}

/** 1 つの手足だけ解く(solveChains の簡易版) */
export function solveChain(
  vrm,
  chainName,
  target,
  bodySurface = null,
  handPoints = null,
  part = "center",
) {
  return solveChains(
    vrm,
    [{ chain: chainName, target, handPoints, part }],
    bodySurface,
  )?.[0] ?? null;
}

/** 今の姿勢で、腕の点が体に入り込んでいる量(確認用)。[{ k: 点の番号, depth: m }] */
export function getPenetrations(vrm, chainName, bodySurface) {
  const ctx = prepare(vrm, [{ chain: chainName }], bodySurface);
  if (!ctx) return [];
  vrm.scene.updateMatrixWorld(true);
  forward(ctx);
  const hits = [];
  findPenetrations(ctx, bodySurface, hits);
  return hits.map(({ k, depth }) => ({ k, depth: +depth.toFixed(4) }));
}

/** 目標の体へ、いちばん深く入っている点の深さ(m。帯の外から数える)。入っていなければ 0 以下 */
function maxPenetration(vrm, goal, bodySurface) {
  const ctx = prepare(vrm, [goal], bodySurface);
  if (!ctx) return 0;
  vrm.scene.updateMatrixWorld(true);
  forward(ctx);
  const hits = [];
  findPenetrations(ctx, bodySurface, hits);
  return hits.reduce((m, h) => Math.max(m, h.depth), 0);
}

/** 腕の骨に沿った線分と太さ(世界座標)。面を選ぶとき、動かしている腕自身に当たらないようにするのに使う */
export function armSegments(vrm, chainName) {
  const ctx = prepare(vrm, [{ chain: chainName }]);
  const c = ctx?.chains[0];
  if (!c?.samples.length) return [];
  vrm.scene.updateMatrixWorld(true);
  const bone = (n) => vrm.humanoid.getNormalizedBoneNode(`${c.side}${n}`);
  const pos = (node) => node.getWorldPosition(new THREE.Vector3());
  const hand = bone("Hand");
  const tip = c.palmLocal.clone().multiplyScalar(2).applyMatrix4(
    hand.matrixWorld,
  );
  return [
    [pos(bone("UpperArm")), pos(bone("LowerArm")), 0.055],
    [pos(bone("LowerArm")), pos(hand), 0.045],
    [pos(hand), tip, 0.05],
  ];
}

/**
 * モデルの上の当たり(hit)から、体の点を決める。三角形の頂点の重みがいちばん大きい骨(人型ボーンまでさかのぼる)を、
 * その点がついている骨にする。向きは、視点の側を向いた面の向き。
 * @returns {{bone: string, point: THREE.Vector3, normal: THREE.Vector3}|null}
 */
export function bodyFromHit(vrm, hit, rayDirection) {
  const mesh = hit?.object;
  const face = hit?.face;
  if (!mesh?.isSkinnedMesh || !face) return null;
  const bones = mesh.skeleton?.bones;
  const si = mesh.geometry.attributes.skinIndex;
  const sw = mesh.geometry.attributes.skinWeight;
  if (!bones || !si || !sw) return null;
  const weight = new Map();
  for (const v of [face.a, face.b, face.c]) {
    for (let k = 0; k < 4; k++) {
      const wk = sw.getComponent(v, k);
      if (wk <= 0) continue;
      const b = bones[si.getComponent(v, k)];
      weight.set(b, (weight.get(b) ?? 0) + wk);
    }
  }
  const humanoid = vrm.humanoid;
  const names = Object.keys(humanoid.humanBones ?? {});
  // 人型ボーンに属さない骨(髪・布・服の骨)は、親をさかのぼって人型ボーンを探す
  const byWeight = new Map();
  for (const [b, w] of weight) {
    let name = null;
    for (let o = b; o && !name; o = o.parent) {
      name = names.find((n) => humanoid.getRawBoneNode(n) === o) ?? null;
    }
    if (name) byWeight.set(name, (byWeight.get(name) ?? 0) + w);
  }
  let bone = null, best = -1;
  for (const [name, w] of byWeight) {
    if (w > best) {
      best = w;
      bone = name;
    }
  }
  if (!bone) return null;
  // 面の向きは三角形ごとにばらつくので、当たった点のまわり(BODY_NORMAL_RADIUS)の面の向きを、面積で重みを付けて平均する
  const pos = mesh.geometry.attributes.position;
  const index = mesh.geometry.index;
  const world = new Float32Array(pos.count * 3);
  const near = new Uint8Array(pos.count);
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
    world.set([v.x, v.y, v.z], i * 3);
    if (v.distanceTo(hit.point) <= BODY_NORMAL_RADIUS) near[i] = 1;
  }
  const normal = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const count = index ? index.count : pos.count;
  for (let t = 0; t < count; t += 3) {
    const a = index ? index.getX(t) : t;
    const b = index ? index.getX(t + 1) : t + 1;
    const c = index ? index.getX(t + 2) : t + 2;
    if (!near[a] && !near[b] && !near[c]) continue;
    e1.fromArray(world, b * 3).sub(v.fromArray(world, a * 3));
    e2.fromArray(world, c * 3).sub(v);
    const n = e1.cross(e2); // 長さが面積の 2 倍
    if (n.dot(rayDirection) > 0) n.negate(); // 視点の側を向ける
    normal.add(n);
  }
  if (normal.lengthSq() < 1e-12) {
    normal.copy(face.normal).transformDirection(mesh.matrixWorld);
    if (normal.dot(rayDirection) > 0) normal.negate();
  }
  normal.normalize();
  return { bone, point: hit.point.clone(), normal };
}

const EYE_PART = /eye(?!line|lash|brow)|_eye$/i;
const _eyeMesh = new WeakMap();
/** 眼球のパーツ(白目・黒目・ハイライトなど)か。肌の穴の奥に凹んで付いている。まつ毛・まぶた・眉は、肌の上にあるので含めない */
export function isEyeMesh(mesh) {
  let is = _eyeMesh.get(mesh);
  if (is === undefined) {
    const materials = [mesh.material].flat();
    is = !!mesh.isMesh && materials.some((m) => EYE_PART.test(m?.name ?? ""));
    _eyeMesh.set(mesh, is);
  }
  return is;
}

const EYE_RING = [0.02, 0.035]; // 穴のまわりの肌を探す、穴の縁からの距離(m)
const EYE_DEPTH = 0.05; // 穴の奥から、これ(m)以内にある肌の面だけ、穴のまわりの肌とみなす
const _ring = new THREE.Raycaster();

/**
 * レイを飛ばし、当たりを近い順に返す。ただし、眼球のパーツ(肌の穴の奥にある)に当たったときは、そこに触れるのではなく、
 * 穴のまわりの肌の面をそのまま延ばして穴をふさいだ所に当たったことにする(穴に指や腕を突っ込まない)。
 * 口の中などは、そのまま。
 * @param {THREE.Raycaster} raycaster
 * @param {THREE.Object3D[]} meshes
 */
export function raycastFillingEyes(raycaster, meshes) {
  const hits = raycaster.intersectObjects(meshes, false);
  if (!hits.some((h) => isEyeMesh(h.object))) return hits;
  const skin = meshes.filter((m) => !isEyeMesh(m));
  const out = [];
  for (const hit of hits) {
    if (!isEyeMesh(hit.object)) {
      out.push(hit);
      continue;
    }
    const patch = eyePatch(raycaster.ray, hit, skin);
    const same = patch &&
      out.some((o) => Math.abs(o.distance - patch.distance) < 1e-4);
    if (patch && !same) out.push(patch);
  }
  return out.sort((a, b) => a.distance - b.distance);
}

/** 眼球に当たったレイを、穴のまわりの肌(の面を延ばした平面)に当て直した当たり。まわりの肌が見つからなければ null */
function eyePatch(ray, eyeHit, skin) {
  const dir = ray.direction;
  const u = new THREE.Vector3().crossVectors(
    dir,
    Math.abs(dir.y) > 0.9
      ? new THREE.Vector3(1, 0, 0)
      : new THREE.Vector3(0, 1, 0),
  ).normalize();
  const v = new THREE.Vector3().crossVectors(dir, u);
  const found = [];
  for (const radius of EYE_RING) {
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const through = eyeHit.point.clone()
        .addScaledVector(u, Math.cos(a) * radius)
        .addScaledVector(v, Math.sin(a) * radius);
      _ring.set(ray.origin, through.sub(ray.origin).normalize());
      const hit = _ring.intersectObjects(skin, false).find((h) =>
        Math.abs(h.distance - eyeHit.distance) < EYE_DEPTH
      );
      if (hit) found.push(hit);
    }
  }
  if (found.length < 3) return null;
  const center = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (const h of found) {
    center.add(h.point);
    if (h.face) {
      n.copy(h.face.normal).transformDirection(h.object.matrixWorld);
      normal.add(n);
    }
  }
  center.divideScalar(found.length);
  if (normal.lengthSq() < 1e-9) return null;
  normal.normalize();
  const denominator = dir.dot(normal);
  if (Math.abs(denominator) < 1e-3) return null;
  const distance = center.clone().sub(ray.origin).dot(normal) / denominator;
  if (distance <= 0) return null;
  // 面と点は、いちばん近い肌のもの(どのボーンについているかや、面の向きを調べるのに使う)
  const point = ray.at(distance, new THREE.Vector3());
  const near = found.reduce((best, h) =>
    h.point.distanceToSquared(point) < best.point.distanceToSquared(point)
      ? h
      : best
  );
  return { ...near, distance, point };
}

/**
 * レイの当たり(hit: three のレイキャストの結果)が、その腕(上腕・前腕・手・指)のメッシュかどうか。
 * 手のひらを置いた点を動かすとき、動かす対象の腕自身に当たって狂わないよう、その腕は無視するために使う。
 * 表面の位置ではなく、当たった三角形がどのボーンにつくかで見分ける(手は表面に接しているので、位置では体と区別できない)
 */
export function isArmHit(vrm, chainName, hit) {
  const mesh = hit?.object;
  const face = hit?.face;
  if (!mesh?.isSkinnedMesh || !face) return false;
  // 体の点は、触れさせる腕(選んだ点が腕にあるとき)だけ置く場所から外す。自分の体や、ほかの腕・脚・頭には置ける
  const spec = specFor(vrm, chainName, bodyFrom.has(vrm) ? "pick" : "seat");
  if (spec.body && !spec.armFrom) return false;
  const side = spec.side;
  // 腕の付け根の上腕から先にある骨はすべて腕(ひねり補助のボーンも含む)
  const root = vrm.humanoid.getRawBoneNode(
    `${side}${IK_CHAINS[chainName].foot ? "UpperLeg" : "UpperArm"}`,
  );
  if (!root) return false;
  const inArm = (b) => {
    for (let o = b; o; o = o.parent) if (o === root) return true;
    return false;
  };
  const bones = mesh.skeleton?.bones;
  const si = mesh.geometry.attributes.skinIndex;
  const sw = mesh.geometry.attributes.skinWeight;
  if (!bones || !si || !sw) return false;
  // 三角形の 3 頂点の、手のボーンへの重みの平均が半分を超えれば、手のメッシュとみなす
  let w = 0;
  for (const v of [face.a, face.b, face.c]) {
    for (let k = 0; k < 4; k++) {
      const wk = sw.getComponent(v, k);
      if (wk > 0 && inArm(bones[si.getComponent(v, k)])) w += wk;
    }
  }
  return w / 3 > 0.5;
}

/** モデルごとの IK 目標点と、その印(マーカー)を管理する */
export class IkManager {
  /** 微調整(丸をつかんで動かす)の間は、体幹を固定して腕だけで合わせる */
  fixTrunk = true;

  /**
   * @param {THREE.Scene} threeScene マーカーを置くシーン
   * @param {{onChange?:()=>void}} callbacks 目標点や状態が変わったとき
   */
  constructor(threeScene, callbacks = {}) {
    this._threeScene = threeScene;
    this._callbacks = callbacks;
    // vrm → { vrm, chains: { [chain]: { target: Vector3, enabled: boolean, marker: Mesh } } }
    this._states = new Map();
    this._routes = new WeakMap(); // モデル → 体の点の選択が、実際に使っている鎖(脚の点は、足の鎖へつなぐ)
    this._pending = {}; // chain → { part, fingers }。目標点を置く前に選んだ部位・指(次に置く目標点に使う)
    this.walk = true; // 届かないとき、体ごと歩いて近づくか
    this._guards = new WeakMap();
    this._activeVrm = null;
    this._geometry = new THREE.SphereGeometry(MARKER_RADIUS, 16, 12);
  }

  /** 編集中のモデル。マーカーはこのモデルのものだけ見せる */
  setActiveVrm(vrm) {
    this._activeVrm = vrm;
    this._refreshMarkers();
    this._callbacks.onChange?.();
  }

  _chains(vrm, create = false) {
    let s = this._states.get(vrm);
    if (!s && create) {
      s = { vrm, chains: {} };
      this._states.set(vrm, s);
    }
    return s?.chains;
  }

  _refreshMarkers() {
    for (const { vrm, chains } of this._states.values()) {
      for (const e of Object.values(chains)) {
        // 手が触れているかを見る邪魔にならないよう、丸は薄くする(つかんで動かすのには使える)
        // 手を置く場所がオフのときは、丸も出さない(消せなくなる)
        e.marker.visible = vrm === this._activeVrm &&
          (e.enabled || !!e.deferred);
        e.marker.material.opacity = e.deferred ? 0.6 : MARKER_OPACITY; // つかんで動かしている間は、見やすく濃くする
      }
    }
  }

  _makeMarker(chain) {
    const material = new THREE.MeshBasicMaterial({
      color: IK_CHAINS[chain].color,
      transparent: true,
      opacity: MARKER_OPACITY,
      depthTest: false,
      depthWrite: false,
    });
    const marker = new THREE.Mesh(this._geometry, material);
    marker.renderOrder = 999;
    marker.userData.ikMarker = true;
    this._threeScene.add(marker);
    return marker;
  }

  /** 目標点を置く(なければ作る)。置いた時点で有効になる */
  setTarget(vrm, chain, position, normal = null, extra = {}) {
    if (!IK_CHAINS[chain]) return;
    const chains = this._chains(vrm, true);
    let e = chains[chain];
    if (e) e.refineId = (e.refineId ?? 0) + 1; // 仕上げの途中なら中止
    if (!e) {
      e = chains[chain] = {
        target: new THREE.Vector3(),
        chain,
        normal: null,
        fingerBase: null,
        roll: 0,
        manualRoll: false, // 手のひらの回転を自分で決めたか(まだなら、いちばん無理のない向きを自動で選ぶ)
        handPoints: null, // 手のメッシュの接触用の点(最初に解くときに集める)
        part: defaultPart(chain), // 面に触れさせる手の部位(HAND_PARTS)、足の部位(FOOT_PARTS)、体の点(BODY_PARTS)
        fingers: ["Index"], // part が "fingers" のとき、触れる指(FINGER_KEYS)
        fingerPoints: null, // 指ごとの接触用の頂点
        fingerBackup: null, // 指で触れる前の、指の姿勢(部位を戻すときに戻す)
        gripFingers: [...FINGER_KEYS], // 握る指(FINGER_KEYS)。握らない指は、そのまま
        gripSpread: 0, // 親指の開き(0〜1)。0 で他の指と一緒に閉じ、1 で広げたまま
        anchor: null, // 目標点が触れている体の部位。体が動いたら、目標点もついていく
        enabled: true,
        marker: this._makeMarker(chain),
      };
    }
    this._dropLegPlan(e);
    e.hold = e.good = null; // 新しく置いたら、腕の姿勢を写し直す
    e.holdSwing = undefined;
    e.keepAsPlaced = false; // 仕上げで面に寄せるか(髪の上に置いたときは、寄せない)
    e.armOnly = !!extra.armOnly;
    e.target.copy(position);
    e.marker.position.copy(position);
    this._setNormal(e, normal);
    this._noteSit(vrm, chain, e);
    this._resetSolveState(vrm, e);
    e.roll = extra.roll ?? 0;
    e.manualRoll = extra.manualRoll ?? false;
    if (partTable(chain)[extra.part]) {
      e.part = extra.part;
    }
    if (Array.isArray(extra.fingers)) {
      const keys = FINGER_KEYS.filter((k) => extra.fingers.includes(k));
      if (keys.length) e.fingers = keys;
    }
    this._clearGrip(vrm, e);
    e.handPoints = null;
    e.fingerPoints = null;
    e.anchor = null;
    // 指の向き(ロール)は、離して確定するまで決めない(それまでは、その手の届きやすい向きに任せる)
    e.fingerBase = e.normal && extra.fingerBase
      ? extra.fingerBase.clone()
      : null;
    e.enabled = true;
    this._attachOwnLeg(vrm, chain, e);
    this._refreshMarkers();
    this._callbacks.onChange?.();
  }

  /**
   * お尻(腰・太ももの付け根の後ろ)の点を選んで、上向きの面(床・椅子)を目標にしたときは、その点を「座る」ための点として扱う
   * (後ろ向きの面のまま解くと、仰向けに寝てしまう)。壁など、横向きの面では、選んだ点のまま、背中を付ける
   */
  _noteSit(vrm, chain, e) {
    const from = bodyFrom.get(vrm);
    if (!from || !IK_CHAINS[chain]?.body) return;
    from.sit = !!(from.butt && e.normal && e.normal.y > 0.7);
  }

  /** 面の外向きの法線を持たせる(null なら、手のひらの向きは指定しない) */
  _setNormal(e, normal) {
    e.normal = normal ? normal.clone().normalize() : null;
  }

  /**
   * 指の向きの基準(ロール 0°)。壁のような面では上向き、床や天井のような面ではモデルの正面の向きを、面の上に落としたもの。
   * 手のひらの回転のスライダーは、これからの角度を表す。
   */
  _canonicalBase(vrm, normal) {
    const f = Math.abs(normal.y) > 0.8
      ? new THREE.Vector3(0, 0, 1).applyQuaternion(
        vrm.scene.getWorldQuaternion(new THREE.Quaternion()),
      )
      : new THREE.Vector3(0, 1, 0);
    f.addScaledVector(normal, -f.dot(normal));
    if (f.lengthSq() < 1e-4) f.set(1, 0, 0).addScaledVector(normal, -normal.x);
    return f.normalize();
  }

  /** 肘・前腕・膝・すねの向き(骨の向き)の基準(ロール 0°)。今の骨の向きを面の上に落としたもの */
  _limbBase(vrm, chain, e) {
    const cur = getEndPoint(vrm, chain, e.part)?.fingerDir;
    if (cur) {
      const f = cur.clone().addScaledVector(e.normal, -cur.dot(e.normal));
      if (f.lengthSq() > 0.09) return f.normalize();
    }
    return this._canonicalBase(vrm, e.normal);
  }

  /** 指(肘・膝などは骨)の向き(基準を、法線まわりにロールの角度だけ回したもの) */
  _fingerDir(e) {
    if (!e.normal || !e.fingerBase) return null;
    return e.fingerBase.clone().applyAxisAngle(e.normal, e.roll);
  }

  /** 手のひらの回転(ロール)を変える。ラジアン。初めて回すときは、今の指の向きを0°にする */
  setRoll(vrm, chain, roll) {
    const e = this._chains(vrm)?.[chain];
    if (!e?.normal) return;
    e.fingerBase ??= limbPart(chain, e.part)
      ? this._limbBase(vrm, chain, e)
      : this._canonicalBase(vrm, e.normal);
    e.armOnly = false; // 手のひらの向きを決めるのは、これまでの IK
    e.manualRoll = true; // 自分で回したら、自動の推定はもうしない
    e.roll = roll;
    if (e.grip) e.grip.dirty = true; // 手の向きが変わるので、握りの接触は調べ直す
  }

  /** 目標点を追随させ始める。手のひらの回転を自分で決めていなければ、動かしている間は向きを縛らない */
  beginFollow(vrm, chain, refine = false) {
    const e = this._chains(vrm)?.[chain];
    if (!e) return;
    e.refineId = (e.refineId ?? 0) + 1; // 仕上げの途中なら中止
    // 置いた点を微調整するときは、決めた手のひらの向きを保ったまま動かす(向きまで自由にすると、体が大きく動いてしまう)
    this._following = e;
    e.refine = refine && !!e.fingerBase;
    // 微調整のドラッグ中は丸だけ動かし、手は離したときに動かす(動かしながら解くと、手が体の裏へ回り込むことがある)
    e.deferred = refine;
    e.pending = null;
    this._refreshMarkers();
    if (e.manualRoll || e.refine) return;
    e.fingerBase = null;
  }

  /**
   * 手のひらを面に置く目標が、腕(と背骨の少しの傾き)で届くなら、それで解くことにする(腰や足は動かさない)。
   * 届かない目標や、触れる部位・手のひらの回転を指定した目標は、これまでの IK で解く。
   * 画面で目標点を置く・動かすたびに呼ぶ。
   * @returns {boolean} 腕だけで解くなら true
   */
  preferArm(vrm, chain) {
    const e = this._chains(vrm)?.[chain];
    if (!e || e.deferred) return !!e?.armOnly;
    e.armOnly = false;
    const hand = chain === "leftHand" || chain === "rightHand";
    // 髪などを載せている手は、体幹を動かさず、腕だけで解く(届かない分は、届く所まで)
    if (hand && e.normal && this._callbacks.trunkFixed?.(vrm, chain)) {
      // まだ解き直していなければ、いまの姿勢を写し直す(置いたあとに姿勢が変わっていることがある)
      if (!e.hold || !e.hold.moved) {
        e.hold = captureArm(vrm, IK_CHAINS[chain].side);
        if (e.hold) {
          e.hold.at = e.target.clone();
          e.good = { target: e.target.clone(), swing: e.hold.swing };
        }
      }
      e.armOnly = true;
      e.anchor = null;
      e.fingerBase = null;
      return true;
    }
    if (!hand || !e.normal || e.manualRoll || e.part !== defaultPart(chain)) {
      return false;
    }
    // 床に手をつくときは、腕だけで解かない。腕だけだと、体の姿勢(接地で持ち上がる高さなど)が変わったときに、手が床から離れる
    if (e.normal.y > 0.9 && Math.abs(e.target.y - floorOf(vrm)) < 0.02) {
      return false;
    }
    const side = IK_CHAINS[chain].side;
    const nodes = ["UpperArm", "LowerArm", "Hand"].map((n) =>
      vrm.humanoid.getNormalizedBoneNode(`${side}${n}`)
    ).filter(Boolean);
    const spine = vrm.humanoid.getNormalizedBoneNode("spine");
    // 前に傾けた分は戻してから、考え直す
    if (spine && e.spineBase) spine.quaternion.copy(e.spineBase);
    e.spineBase = spine?.quaternion.clone() ?? null;
    const before = nodes.map((n) => n.quaternion.clone());
    let gap = this._reachWithArm(vrm, chain, e, false);
    // 少し足りないだけなら、背骨を目標の側へ傾ける(最大 30°)
    for (let i = 0; spine && i < 10 && gap > 0.02 && gap < 0.2; i++) {
      this._leanTo(vrm, spine, e.target, THREE.MathUtils.degToRad(3));
      gap = this._reachWithArm(vrm, chain, e, false);
    }
    // 腕だけだと手首が可動域を超えるなら、これまでの IK で解く(手首の可動域も守る)
    e.armOnly = gap <= ARM_ONLY_GAP && !this._wristOver(vrm, chain);
    if (e.armOnly) {
      e.anchor = null;
      e.fingerBase = null;
    } else {
      nodes.forEach((n, i) => n.quaternion.copy(before[i]));
      if (spine) spine.quaternion.copy(e.spineBase);
      e.spineBase = null;
      vrm.humanoid.update();
    }
    return e.armOnly;
  }

  /** 背骨を、上半身が point の側へ倒れる向きに angle だけ回す */
  _leanTo(vrm, spine, point, angle) {
    vrm.scene.updateMatrixWorld(true);
    const up = new THREE.Vector3(0, 1, 0);
    const toward = point.clone()
      .sub(spine.getWorldPosition(new THREE.Vector3()));
    const axis = up.clone().cross(toward.setY(0));
    if (axis.lengthSq() < 1e-6) return;
    const parent = spine.parent.getWorldQuaternion(new THREE.Quaternion());
    const turn = new THREE.Quaternion()
      .setFromAxisAngle(axis.normalize(), angle);
    spine.quaternion.premultiply(
      parent.clone().invert().multiply(turn).multiply(parent),
    );
  }

  /** 腕だけを動かして、手のひらを目標の面に置く。戻り値は、残った距離(m) */
  _reachWithArm(vrm, chain, e, clamp = true, retry = true) {
    // 下に入れた直後(目標がまだ動いていない)は、いまの姿勢のまま。解き直すと、手首の向きが変わる
    if (e.hold?.at && e.target.distanceToSquared(e.hold.at) < 1e-10) return 0;
    const gap = this._solveArm(vrm, chain, e);
    if (e.hold && !e.hold.bad) {
      e.good = { target: e.target.clone(), swing: e.holdSwing };
      e.hold.rejects = 0;
    } else if (e.hold && retry && e.good) {
      // 腕・手が体の中に入る姿勢は採らない。最後に問題なかった目標との間で、行けるところまで進める。
      // 何度続けても進めないときは、いまの状態を基準にして、動かせなくなるのを防ぐ
      const goal = e.target.clone();
      e.hold.rejects = (e.hold.rejects ?? 0) + 1;
      // 最初から深く入っていた姿勢だけ、動かせなくなるのを避けるために、基準を取り直す(浅いときは、押し続けても通さない)
      if (e.hold.rejects >= 6 && e.hold.inside > 0.02) {
        e.hold.inside = e.hold.insideNow;
        e.hold.rejects = 0;
        e.hold.bad = false;
        e.good = { target: goal, swing: e.holdSwing };
        return gap;
      }
      const near = moveWithin(e.good.target, goal, (p) => {
        e.target.copy(p);
        e.holdSwing = e.good.swing;
        this._solveArm(vrm, chain, e);
        return !e.hold.bad;
      }, 3);
      e.target.copy(near);
      e.holdSwing = e.good.swing;
      this._solveArm(vrm, chain, e);
      e.hold.bad = false;
      e.marker?.position.copy(e.target);
      return gap;
    }
    // 手首が可動域を超えるなら、体幹を固定している間は、可動域の中へ収める
    if (clamp && !e.hold) this._clampWrist(vrm, chain);
    return gap;
  }

  /** 腕を目標へ合わせる(1回分)。体の中に入ったかを e.hold.bad に記録する */
  _solveArm(vrm, chain, e) {
    const point = e.target.clone().addScaledVector(e.normal, -SURFACE_OFFSET);
    const gap = reachArm(vrm, IK_CHAINS[chain].side, point, {
      normal: e.normal,
      axis: null,
    }, e.hold ? this._holdOpts(vrm, chain, e) : null) / vrm.scene.scale.x;
    if (!e.hold) return gap;
    e.hold.moved = true;
    const out = this._holdOut;
    this._holdOut = null;
    if (out?.swing === undefined) {
      e.hold.bad = false;
      return gap;
    }
    e.holdSwing = out.swing;
    const side = IK_CHAINS[chain].side;
    const inside = Math.max(
      out.inside ?? 0,
      (this._callbacks.getHandInside?.(vrm, side) ?? 0) - 0.015,
    );
    e.hold.insideNow = inside;
    e.hold.inside = Math.min(e.hold.inside ?? Infinity, inside);
    e.hold.bad = inside > e.hold.inside + 0.004;
    return gap;
  }

  /** 下に入れた手の腕(肘の向き・手の向きは保つ。体にめり込むときだけ肘を振る) */
  _holdOpts(vrm, chain, e) {
    const side = IK_CHAINS[chain].side;
    const cost = this._callbacks.getArmProbe?.(vrm, side);
    if (!cost) return { hold: e.hold };
    const out = {};
    const handCost = this._callbacks.getHandProbe?.(vrm, side);
    const opts = { hold: e.hold, cost, swing: e.holdSwing, out, handCost };
    // reachArm が結果を out に書く。次の回のために覚える
    opts.out = out;
    this._holdOut = out;
    return opts;
  }

  /** 手首の向きが、可動域(bone-limits.json)を超えているか */
  _wristOver(vrm, chain) {
    const name = `${IK_CHAINS[chain].side}Hand`;
    const node = vrm.humanoid.getNormalizedBoneNode(name);
    const lim = getBoneLimit(name);
    if (!node || !lim) return false;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    _fe.setFromQuaternion(node.quaternion, lim.order);
    const tol = THREE.MathUtils.degToRad(2);
    return ["x", "y", "z"].some((axis) => {
      const v = _fe[axis] * (axis === "y" ? 1 : flip);
      return v < lim[axis][0] - tol || v > lim[axis][1] + tol;
    });
  }

  _clampWrist(vrm, chain) {
    const name = `${IK_CHAINS[chain].side}Hand`;
    const node = vrm.humanoid.getNormalizedBoneNode(name);
    if (!node || !this._wristOver(vrm, chain)) return;
    clampToLimit(node, name, vrm.meta?.metaVersion === "0" ? -1 : 1);
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
  }

  /** 追随を終える(離した)。手の点を取り直し、手のひらの回転を自分で決めていなければ、いちばん無理のない向きを選ぶ */
  endFollow(vrm, chain) {
    this._following = null;
    const e = this._chains(vrm)?.[chain];
    if (!e) return;
    if (e.deferred) {
      const pending = e.pending;
      e.deferred = false;
      e.pending = null;
      this._refreshMarkers();
      if (pending) {
        this.moveTarget(vrm, chain, pending.position, pending.normal);
      }
    }
    // 腕だけで届くなら、向きの自動選択や仕上げ(体も動く)はしない
    if (this.preferArm(vrm, chain)) {
      e.refine = false;
      this._callbacks.onChange?.();
      return;
    }
    if (IK_CHAINS[chain].foot && !limbPart(chain, e.part)) {
      // 足: 接触の頂点や握りは使わない。向きは、今の足の向きから始める(回転のスライダーで変える)
      if (e.normal && !e.fingerBase) {
        e.fingerBase = this._footBase(vrm, chain, e);
      }
      // 自分の体(反対の脚・手など)に付ける目標は、その部位についていく(体を動かしても、触れる位置がずれない)
      this._attach(vrm, chain, e);
      if (e.anchor && !this._ownAnchor(vrm, e)) e.anchor = null;
      if (e.anchor && e.fingerBase) e.anchor.b0 = e.fingerBase.clone();
      e.refine = false;
      this._callbacks.onChange?.();
      return;
    }
    this._collectPoints(vrm, chain, e);
    this._attach(vrm, chain, e); // 体幹につく部位なら、向きを選ぶときも体幹を固定する
    if (e.grip) e.grip.dirty = true;
    const refine = e.refine;
    // 微調整のあとは、今の向きのまま届いていれば、向きは選び直さない(選び直すと、姿勢が大きく変わる)
    let keep = false;
    if (refine && e.fingerBase) {
      this._ensurePoints(vrm, chain, e);
      const r = solveChains(
        vrm,
        [{ ...this._goal(chain, e), planted: this._plantedNow(vrm, e) }],
        this._surfaces(vrm) ?? null,
      )?.[0];
      keep = !!r && r.posErr <= RETRY_ERROR && r.depth <= STUCK_DEPTH;
    }
    e.refine = false;
    // 体の点(お尻・背中など)には、指の向きのようなロールがないので、法線だけを合わせる(腕の点は、手と同じく選ぶ)
    const rollFree = IK_CHAINS[chain].body &&
      !specFor(vrm, chain, e.part).armFrom;
    if (
      !keep && e.normal && !e.manualRoll && !rollFree &&
      !this._plantedNow(vrm, e)
    ) this.autoRoll(vrm, chain);
    // 置いた姿勢はすぐ描画させて、接触の仕上げは、そのあとで少しずつ行う(1 回ごとに間をあけて、画面を止めない)
    this._refineContact(vrm, chain, e);
  }

  /**
   * 目標点を、いちばん近い体の部位につける。その部位が動いたとき(ポーズを変える、モデルを動かす)、目標点もついていく。
   * 体の表面から離れている(床や物の上など)ときは、つけない(ワールドに固定)
   */
  _attach(vrm, chain, e) {
    e.anchor = null;
    // 床に置いた体の点は、部位につけない。足元や座った尻が床の目標に重なると、目標が体についていき、床に届かなくなる
    if (
      IK_CHAINS[chain].body && !specFor(vrm, chain, e.part).armFrom &&
      e.normal?.y > 0.99 && Math.abs(e.target.y) < 0.005
    ) return;
    const bodySurface = this._surfaces(vrm);
    if (!bodySurface?.length) return;
    vrm.scene.updateMatrixWorld(true);
    const side = specFor(vrm, chain, e.part).side;
    let best = null;
    let bestName = null;
    let bestDist = 0;
    for (const { name, node, offset, shape, other } of bodySurface) {
      if (
        !node || !offset || !name ||
        (!other && isOwnPart(name, side, IK_CHAINS[chain].foot))
      ) {
        continue;
      }
      if (other) node.updateWorldMatrix(true, false); // 他のモデルの今の姿勢で判定する
      _m.multiplyMatrices(node.matrixWorld, offset);
      const r = shape.calculateCollision(_m, e.target, ANCHOR_RADIUS, _dir);
      if (r < bestDist) {
        bestDist = r;
        best = node;
        bestName = name;
      }
    }
    if (!best) return;
    // 体幹: 背骨・胸と、腰(脚は除く。腰の骨についた下腹・お尻は、腰を動かすと目標ごと動く)
    const hipsY = vrm.humanoid.getNormalizedBoneNode("hips")
      .getWorldPosition(_hv1).y;
    const under = (names) =>
      names.map((b) => vrm.humanoid.getNormalizedBoneNode(b)).filter(Boolean)
        .some((t) => {
          for (let o = best; o; o = o.parent) if (o === t) return true;
          return false;
        });
    e.anchor = {
      name: bestName,
      node: best,
      // 腰の骨についた点は、腰より上(下腹・腰まわり)だけ体幹の目標とする。腰より下(太ももの付け根・お尻の下)は、腰を曲げて近づけるので固定しない
      trunk: under(TRUNK_BONES) ||
        (under(["hips"]) && !under(["leftUpperLeg", "rightUpperLeg"]) &&
          e.target.y >= hipsY),
      own: (() => {
        for (let o = best; o; o = o.parent) if (o === vrm.scene) return true;
        return false;
      })(),
      inv: best.matrixWorld.clone().invert(),
      p0: e.target.clone(),
      n0: e.normal?.clone() ?? null,
      b0: e.fingerBase?.clone() ?? null,
    };
    // 関節のそばの点は、皮膚と同じように、近くの骨の動きを重みで混ぜてついていく
    vrm.scene.updateMatrixWorld(true);
    const blend = skinBlend(vrm, e.target);
    // 選んだ骨が混ぜる骨に入っていないとき(別の部位の皮膚が近くにあるだけ)は、混ぜない
    // 選んだ骨が、皮膚がいちばん強く付いている骨のときは、そのまま骨についていく(関節の反対側の骨を混ぜると、かえってずれる)
    const main = blend?.reduce((m, b) => (b.w > m.w ? b : m));
    if (main && main.node !== best && blend.some((b) => b.node === best)) {
      e.anchor.blend = blend.map(({ node, w }) => ({
        node,
        w,
        inv: node.matrixWorld.clone().invert(),
      }));
    }
  }

  /** 肩から、触れる部位までの届く長さ(手なら腕の長さ、肘なら上腕の長さ) */
  _armReach(pos, arm, part) {
    const upper = pos(arm[0]).distanceTo(pos(arm[1]));
    const lower = pos(arm[1]).distanceTo(pos(arm[2]));
    const r = HAND_PARTS[part]?.reach ?? [1, 1];
    return upper * r[0] + lower * r[1];
  }

  /** 目標点を、つけた体の部位の動きに合わせて動かす */
  _followAnchor(e) {
    const a = e.anchor;
    if (!a || e.deferred) return; // 微調整のドラッグ中は、丸を引き戻さない
    _m.multiplyMatrices(a.node.matrixWorld, a.inv);
    if (a.blend) {
      e.target.set(0, 0, 0);
      for (const { node, w, inv } of a.blend) {
        e.target.addScaledVector(
          _sv.copy(a.p0).applyMatrix4(
            _bm.multiplyMatrices(node.matrixWorld, inv),
          ),
          w,
        );
      }
    } else e.target.copy(a.p0).applyMatrix4(_m);
    if (a.blend) {
      // 向きは、いちばん重みの大きい骨に合わせる
      let top = a.blend[0];
      for (const b of a.blend) if (b.w > top.w) top = b;
      _m.multiplyMatrices(top.node.matrixWorld, top.inv);
    }
    e.marker.position.copy(e.target);
    if (a.n0 && e.normal) e.normal.copy(a.n0).transformDirection(_m);
    if (a.b0 && e.fingerBase) e.fingerBase.copy(a.b0).transformDirection(_m);
  }

  /** 接触用の頂点を、今の姿勢で集め直す(部位に合わせて、手のひら側か、指ごと) */
  _collectPoints(vrm, chain, e) {
    if (e.part === "fingers") {
      e.fingerPoints = collectFingerPoints(vrm, chain, FINGER_KEYS);
    } else {
      e.handPoints = collectHandPoints(vrm, chain, e.part);
    }
  }

  /** 接触用の頂点が無ければ集める */
  _ensurePoints(vrm, chain, e) {
    if (e.part === "fingers") {
      e.fingerPoints ??= collectFingerPoints(vrm, chain, FINGER_KEYS);
    } else {
      e.handPoints ??= collectHandPoints(vrm, chain, e.part);
    }
  }

  /** 触れる指のボーン名(解くときに、姿勢を保存・復元する対象) */
  _fingerBoneNames(chain, e) {
    if (e.part !== "fingers") return [];
    const side = IK_CHAINS[chain].side;
    return FINGER_KEYS.flatMap((k) =>
      FINGER_JOINTS[k].map(([n]) => `${side}${n}`)
    );
  }

  /**
   * 指で触れるための指の準備。触れる指はまっすぐに伸ばし(そこから曲げて面に合わせる)、触れない指(親指以外)は軽く曲げておく。
   * 元の指の姿勢は、部位を戻すときのために覚えておく
   */
  _prepareFingers(vrm, chain, e) {
    const side = IK_CHAINS[chain].side;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    e.fingerBackup ??= new Map(
      FINGER_KEYS.flatMap((k) =>
        FINGER_JOINTS[k].map(([n]) => {
          const node = vrm.humanoid.getNormalizedBoneNode(`${side}${n}`);
          return node ? [node, node.quaternion.clone()] : null;
        }).filter(Boolean)
      ),
    );
    for (const key of FINGER_KEYS) {
      const touching = e.fingers.includes(key);
      for (const [name] of FINGER_JOINTS[key]) {
        const node = vrm.humanoid.getNormalizedBoneNode(`${side}${name}`);
        if (!node) continue;
        if (touching) {
          node.quaternion.identity();
        } else if (key !== "Thumb") {
          const limit = getBoneLimit(`${side}${name}`);
          const [lo, hi] = limit?.z ?? [0, 0];
          const flex = Math.abs(lo) > Math.abs(hi) ? lo : hi; // 曲げる側の端
          node.quaternion.setFromEuler(
            _eul.set(0, 0, flex * CURL_RATIO * flip, limit?.order ?? "XYZ"),
          );
        }
      }
    }
    vrm.scene.updateMatrixWorld(true);
  }

  /** 指で触れる前の指の姿勢に戻す */
  _restoreFingers(vrm, e) {
    if (!e.fingerBackup) return;
    for (const [node, q] of e.fingerBackup) node.quaternion.copy(q);
    e.fingerBackup = null;
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 手のひらの回転(ロール)を、30° ごとに試して、いちばん損失(届かなさ・体への入り込み・関節を動かす量)の少ない向きにする。
   * 試した姿勢は元に戻す(本当の姿勢は、そのあと毎フレームの解で、選んだ向きへ落ち着く)。
   */
  autoRoll(vrm, chain) {
    const e = this._chains(vrm)?.[chain];
    if (!e?.normal) return;
    if (limbPart(chain, e.part)?.noAutoRoll) return; // 肘など、面の上での回転は自分で回すまで決めない
    const bodySurface = this._surfaces(vrm) ?? null;
    // 他の手も有効なら、体幹を共有するので一緒に解く(他の手の目標は、今のロールのまま)
    const others = Object.entries(this._chains(vrm)).filter(([c, o]) =>
      c !== chain && o.enabled
    );
    const boneNames = new Set(IK_CHAINS[chain].joints.map((j) => j.bone));
    for (const [c] of others) {
      IK_CHAINS[c].joints.forEach((j) => boneNames.add(j.bone));
    }
    for (const n of this._fingerBoneNames(chain, e)) boneNames.add(n);
    for (const [c, o] of others) {
      for (const n of this._fingerBoneNames(c, o)) boneNames.add(n);
    }
    const nodes = [...boneNames].map((b) =>
      vrm.humanoid.getNormalizedBoneNode(b)
    ).filter(Boolean);
    const arm = IK_CHAINS[chain].joints
      .filter((j) => !BEND_BONES.includes(j.bone))
      .map((j) => vrm.humanoid.getNormalizedBoneNode(j.bone))
      .filter(Boolean);
    const savedPose = nodes.map((n) => n.quaternion.clone());
    savedPose.hip = hipOffset(vrm);
    const setPose = (pose) => {
      nodes.forEach((n, i) => n.quaternion.copy(pose[i]));
      settleHipBend(vrm, pose.hip);
    };
    vrm.scene.updateMatrixWorld(true);
    const base = this._canonicalBase(vrm, e.normal);
    for (const [c, o] of others) this._ensurePoints(vrm, c, o);

    // 向きを 30° ごとに試す。seed は解の出発点: 'current' は今の姿勢、'rest' は腕を初期姿勢に戻す、
    // 'via' は初期姿勢から、いったん目標の手前(面の外側)へ手を持っていってから目標へ向かう(頭の上など、まっすぐ解くと腕がはまる所用)
    const search = (seed) => {
      let best = null;
      // 位置だけで先に解く段は、初期姿勢からのときだけ使う(今の姿勢の近くを試すだけなら、いらない。重い)
      const options = { presolve: seed === "rest" };
      for (let i = 0; i < ROLL_CANDIDATES; i++) {
        const roll = -Math.PI + (i * 2 * Math.PI) / ROLL_CANDIDATES;
        const fingerDir = base.clone().applyAxisAngle(e.normal, roll);
        setPose(savedPose);
        if (seed !== "current") arm.forEach((n) => n.quaternion.identity());
        vrm.scene.updateMatrixWorld(true);
        const goals = [
          {
            ...this._goal(chain, e),
            target: this._target(e, fingerDir),
          },
          ...others.map(([c, o]) => this._goal(c, o)),
        ];
        if (seed === "via") {
          const via = [{
            ...goals[0],
            target: {
              ...goals[0].target,
              position: e.target.clone().addScaledVector(
                e.normal,
                VIA_DISTANCE,
              ),
            },
          }, ...goals.slice(1)];
          for (let pass = 0; pass < 2; pass++) {
            solveChains(vrm, via, bodySurface, options);
          }
        }
        let results = null;
        for (let pass = 0; pass < 2; pass++) {
          results = solveChains(vrm, goals, bodySurface, options);
        }
        if (!results) continue;
        const score = results[0].totalCost + EFFORT_WEIGHT * results[0].effort;
        if (!best || score < best.score) {
          const pose = nodes.map((n) => n.quaternion.clone());
          pose.hip = hipOffset(vrm);
          best = { roll, score, posErr: results[0].posErr, pose };
        }
      }
      return best;
    };
    let best = search("current");
    if (best && best.posErr > RETRY_ERROR) {
      for (const seed of ["rest", "via"]) {
        const retry = search(seed);
        if (retry && retry.score < best.score * 0.7) best = retry;
      }
    }
    if (!best) {
      setPose(savedPose);
      return;
    }
    setPose(best.pose);
    vrm.scene.updateMatrixWorld(true);
    e.fingerBase = base;
    e.roll = best.roll;
  }

  /** 解くための目標(solveChains の goals の 1 つ)を作る */
  _goal(chain, e) {
    if (IK_CHAINS[chain].foot && limbPart(chain, e.part)) {
      // 膝・すね: 手と同じく、メッシュの接触点と法線で合わせる
      return {
        chain,
        part: e.part,
        handPoints: e.handPoints,
        touching: e.anchor?.own ? e.anchor.name : null,
        lockTrunk: false,
        // 膝・すねは、まず向き(面に向ける側)を合わせる。向きを緩めて位置だけ合わせると、膝が横を向いたまま床に付く
        target: Object.assign(this._target(e, this._fingerDir(e)), {
          rotBoost: LIMB_ROT_BOOST,
        }),
      };
    }
    if (IK_CHAINS[chain].foot) {
      return {
        chain,
        part: e.part,
        handPoints: null,
        lockTrunk: false,
        ownBody: !!e.anchor?.own && !ARM_ANCHOR.test(e.anchor.name), // 腕の目標は、腰を動かしても腕のほうが目標へ解き直されるので、腰を使ってよい
        touch: e.anchor?.own ? e.anchor.name : null, // 触れる相手の部位(自分の体)。その部位の当たり判定は、避けない
        target: this._footTarget(e, this._fingerDir(e)),
      };
    }
    return {
      chain,
      handPoints: e.handPoints,
      touching: e.anchor?.own ? e.anchor.name : null,
      part: e.part,
      fingers: e.fingers,
      fingerPoints: e.fingerPoints,
      // 目標が体幹について動く部位につけてあれば、体幹を曲げても届きやすくならず、目標ごと動いてずれていくだけなので、体幹は固定する
      lockTrunk: !!e.anchor?.trunk || (!!e.refine && this.fixTrunk),
      // 手のひらを面に向けたまま、指を面の上でどちらへ向けるか(ロール)
      target: this._target(e, this._fingerDir(e)),
    };
  }

  /**
   * 足の目標。足裏を面に向け、つま先を面の上で flat へ向ける。かかとだけ・つま先だけで触れるときは、足を傾ける(足首から先だけで、つま先やかかとを浮かせる)
   */
  _footTarget(e, flat) {
    const target = { position: e.target, palmNormal: null, fingerDir: null };
    if (!e.normal) return target;
    // 自分の体(反対の脚など)へ、垂直には当てられないとき、式で求めた斜めの向きを、向きの目標にする
    if (e.relaxed && e.anchor && e.relaxed.key === ownKey(e)) {
      target.palmNormal = e.relaxed.palmNormal.clone();
      target.fingerDir = e.relaxed.fingerDir.clone();
      return target;
    }
    const t = (FOOT_PARTS[e.part] ?? FOOT_PARTS.sole).tilt;
    const c = Math.cos(t), s = Math.sin(t);
    target.palmNormal = e.normal.clone().multiplyScalar(-c);
    if (!flat) return target;
    target.palmNormal.addScaledVector(flat, s);
    target.fingerDir = flat.clone().multiplyScalar(c).addScaledVector(
      e.normal,
      s,
    );
    return target;
  }

  /**
   * 足の向き(つま先の向き)の基準(ロール 0°)。床のような面では、今の足の向きを面の上に落としたもの。落とせなければ(壁など)、手と同じ基準
   */
  _footBase(vrm, chain, e) {
    const cur = getEndPoint(vrm, chain, e.part)?.fingerDir;
    if (cur && Math.abs(e.normal.y) > 0.8) {
      const f = cur.clone().addScaledVector(e.normal, -cur.dot(e.normal));
      if (f.lengthSq() > 0.09) return f.normalize();
    }
    return this._canonicalBase(vrm, e.normal);
  }

  /**
   * 手のひらの向きと指の向きの目標。指の向き flat は、面の上での向き。
   * 指で触れるときは、指先から面に当たるように、手を面に対して傾ける(手首が浮く)
   */
  _target(e, flat) {
    const target = {
      position: e.target,
      palmNormal: e.normal ? e.normal.clone().negate() : null,
      fingerDir: flat,
    };
    if (e.part === "fingers" && e.normal) target.surfaceNormal = e.normal;
    if (e.part === "fingers" && e.normal && flat) {
      const c = Math.cos(FINGER_TILT), s = Math.sin(FINGER_TILT);
      target.palmNormal = e.normal.clone().multiplyScalar(-c)
        .addScaledVector(flat, -s);
      target.fingerDir = flat.clone().multiplyScalar(c)
        .addScaledVector(e.normal, -s);
    }
    return target;
  }

  /** ドラッグ中の移動(UI の更新はしない)。normal を渡せば、手のひらの向きも更新する(指の向きの基準は、新しい面へ落とし直す) */
  /** いま置いた目標を、仕上げで面に寄せない(髪の上に置いたとき) */
  keepAsPlaced(vrm, chain) {
    const e = this._chains(vrm)?.[chain];
    if (e) e.keepAsPlaced = true;
  }

  moveTarget(vrm, chain, position, normal = undefined) {
    const e = this._chains(vrm)?.[chain];
    if (!e) return;
    if (e.deferred) {
      e.marker.position.copy(position);
      e.pending = { position: position.clone(), normal: normal?.clone() };
      return;
    }
    this._dropLegPlan(e);
    e.armOnly = !!normal && !!this._callbacks.trunkFixed?.(vrm, chain);
    // 髪を載せた手は、動かす前の肘と手の向きのまま動かす(姿勢が大きく変わらないように)
    if (!e.armOnly) e.hold = e.holdSwing = e.good = null;
    else if (!e.hold) {
      e.hold = captureArm(vrm, IK_CHAINS[chain].side);
      if (e.hold) {
        e.hold.at = e.target.clone();
        e.good = { target: e.target.clone(), swing: e.hold.swing };
      }
    }
    e.target.copy(position);
    e.marker.position.copy(position);
    e.anchor = null; // 動かしている間は、体にはつけない(離したときにつけ直す)。自分の足だけは例外(下)
    if (!normal) {
      this._attachOwnLeg(vrm, chain, e);
      return;
    }
    this._setNormal(e, normal);
    this._noteSit(vrm, chain, e);
    if (e.fingerBase) {
      e.fingerBase.addScaledVector(e.normal, -e.fingerBase.dot(e.normal));
      if (e.fingerBase.lengthSq() < 1e-4) {
        e.fingerBase = this._canonicalBase(vrm, e.normal);
      } else {
        e.fingerBase.normalize();
      }
    }
    this._attachOwnLeg(vrm, chain, e);
  }

  /** 足を残して解く目標か。足の目標も指定しているときは、足の置き方が優先なので、これまでの解き方にする */
  _plantedNow(vrm, e) {
    return (isPlanted(e) || isKneeOnThigh(vrm, e)) &&
      !Object.entries(this._chains(vrm) ?? {}).some(([c, o]) =>
        o.enabled && IK_CHAINS[c].foot
      );
  }

  /**
   * 手・体の目標が自分のすね・足の上なら、すぐ体につける。離すまでつけないと、ボタンを押している間は
   * 遠くの床の点と同じ扱いになり、歩いたり寝たりして、足(つまり触りたい所)が目標から離れてしまう
   */
  _attachOwnLeg(vrm, chain, e) {
    this._attach(vrm, chain, e);
    if (
      e.anchor &&
      !(IK_CHAINS[chain].foot
        ? isOnOtherLeg(chain, e)
        : isPlanted(e) || isKneeOnThigh(vrm, e))
    ) e.anchor = null;
  }

  /** 握る指(FINGER_KEYS のうち 1 本以上)と、親指の開き(0〜1) */
  getGripSetup(vrm, chain) {
    const e = this._chains(vrm)?.[chain];
    return {
      fingers: e?.gripFingers ?? [...FINGER_KEYS],
      spread: e?.gripSpread ?? 0,
    };
  }

  /** 握る指を決める。握らない指は、握る前の姿勢のままにする */
  setGripFingers(vrm, chain, keys) {
    const e = this._chains(vrm)?.[chain];
    const next = FINGER_KEYS.filter((k) => keys.includes(k));
    if (!e || !next.length) return;
    e.gripFingers = next;
    if (e.grip) e.grip.dirty = true; // 新しく握る指の接触を調べる
    this._callbacks.onChange?.();
  }

  /** 親指の開き。大きいほど、親指を広げたまま(0 なら、他の指と同じだけ閉じる) */
  setGripSpread(vrm, chain, spread) {
    const e = this._chains(vrm)?.[chain];
    if (!e) return;
    e.gripSpread = Math.min(1, Math.max(0, spread));
    this._callbacks.onChange?.();
  }

  /** 握りの状態(0〜1)。0 なら握っていない */
  getGrip(vrm, chain) {
    return this._chains(vrm)?.[chain]?.grip?.amount ?? 0;
  }

  /**
   * 手のひらで触れた手の指を、触れるまで曲げていく(握る)。amount: 0(開く)〜1(触れるまで、または可動域の端まで閉じる)。
   * 指ごとに、体の表面・床・置いた物に触れたところで止まる。手のひらの位置は動かさず、指の関節だけを変える。
   */
  setGrip(vrm, chain, amount) {
    const e = this._chains(vrm)?.[chain];
    if (!e || e.part === "fingers") return;
    const a = Math.min(1, Math.max(0, amount));
    if (a === 0) {
      this._clearGrip(vrm, e);
    } else {
      e.grip ??= this._initGrip(vrm, chain);
      e.grip.amount = a;
    }
    this._callbacks.onChange?.();
  }

  /** 触れるまで、いっぱいに握る(接触は調べ直す) */
  autoGrip(vrm, chain) {
    const e = this._chains(vrm)?.[chain];
    if (!e || e.part === "fingers") return;
    e.grip ??= this._initGrip(vrm, chain);
    e.grip.amount = 1;
    e.grip.dirty = true;
    e.grip.stamp = 0; // すぐ調べ直す
    this._callbacks.onChange?.();
  }

  /**
   * 親指の先の 2 つの関節(第 2・第 1 関節)の、曲げる軸と最大の角度。
   * 親指は、指と違って y 軸まわりに曲がる(指先が手のひらを横切って小指側へ閉じる)。曲げる側の向きは、可動域の大きいほう
   * (右手は左手のミラーなので、符号が逆になる)。戻り値は [null, 第 2 関節, 第 1 関節]
   */
  _thumbFlex(vrm, side) {
    const flex = (name) => {
      if (!vrm.humanoid.getNormalizedBoneNode(`${side}${name}`)) return null;
      const [lo, hi] = getBoneLimit(`${side}${name}`)?.y ?? [0, 0];
      const dir = Math.abs(hi) >= Math.abs(lo) ? 1 : -1;
      return {
        axis: new THREE.Vector3(0, dir, 0),
        max: Math.abs(dir > 0 ? hi : lo),
      };
    };
    const prox = flex("ThumbProximal"), dist = flex("ThumbDistal");
    return prox && dist ? [null, prox, dist] : null;
  }

  /**
   * 親指を曲げる向き(x・y・z の可動域の、下端 -1 / 上端 +1 / 動かさない 0)を、実際に曲げてみて決める。
   * 親指の軸の向きはモデルによって違うので、人差し指の腹にいちばん近づく組み合わせを選ぶ。
   */
  _thumbGripDirections(vrm, side, flex) {
    const names = ["ThumbMetacarpal", "ThumbProximal", "ThumbDistal"];
    const nodes = names.map((n) =>
      vrm.humanoid.getNormalizedBoneNode(`${side}${n}`)
    );
    const target = vrm.humanoid.getNormalizedBoneNode(
      `${side}IndexIntermediate`,
    );
    if (nodes.some((n) => !n) || !target || !flex) return [-1, 1, 1];
    const limits = names.map((n) => getBoneLimit(`${side}${n}`));
    const saved = nodes.map((n) => n.quaternion.clone());
    vrm.scene.updateMatrixWorld(true);
    // 狙う点: 人差し指の中節から、手のひら側(PALM_NORMAL)へ指の太さ分だけ出した所(親指の腹が、人差し指の腹と向かい合う位置)
    const hand = vrm.humanoid.getNormalizedBoneNode(`${side}Hand`);
    const goal = target.getWorldPosition(new THREE.Vector3());
    if (hand) {
      goal.addScaledVector(
        PALM_NORMAL.clone().transformDirection(hand.matrixWorld),
        0.012,
      );
    }
    const tip = new THREE.Vector3();
    let best = [-1, 1, 1], bestDist = Infinity;
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) {
        for (const dz of [-1, 0, 1]) {
          if (!dx && !dy && !dz) continue;
          const d = [dx, dy, dz];
          nodes.forEach((n, i) => {
            const l = limits[i];
            const v = (range, dir) =>
              dir === 0 ? 0 : range?.[dir > 0 ? 1 : 0] ?? 0;
            // 付け根(0 番目)は x・y・z、その先の 2 つの関節は、手のひら側への曲げの軸で最大まで
            if (i === 0) {
              n.quaternion.setFromEuler(
                _eul.set(
                  v(l?.x, dx),
                  v(l?.y, dy),
                  v(l?.z, dz),
                  l?.order ?? "XYZ",
                ),
              );
            } else {
              n.quaternion.setFromAxisAngle(flex[i].axis, flex[i].max);
            }
          });
          nodes[0].updateMatrixWorld(true);
          // 親指の先(末節の関節から、一つ前の節と同じ向きに少し伸ばした点)が、手のひらに近いか
          nodes[2].getWorldPosition(tip);
          tip.addScaledVector(
            tip.clone().sub(nodes[1].getWorldPosition(_v1)),
            0.7,
          );
          const dist = tip.distanceTo(goal);
          if (dist < bestDist) {
            bestDist = dist;
            best = d;
          }
        }
      }
    }
    nodes.forEach((n, i) => n.quaternion.copy(saved[i]));
    vrm.scene.updateMatrixWorld(true);
    return best;
  }

  /**
   * 親指の「いっぱいに閉じた姿勢」を、他の指(人差し指から順に、握る指のうち最初の 1 本)の指先と向かい合う姿勢にする。
   * 親指の関節の可動域を粗い格子で試し、指先の腹が相手の指先の腹とちょうど向かい合うものから、触れていない姿勢を選ぶ。
   * (他の指が物を囲んで止まっていれば、親指もその物の側へ回る。決められなければ、曲げる向きだけを決めた姿勢のまま)
   */
  _fitThumb(vrm, chain, e, sweep) {
    const grip = e.grip;
    const side = IK_CHAINS[chain].side;
    const goalKey = ["Index", "Middle", "Ring", "Little"].find((k) =>
      e.gripFingers.includes(k)
    );
    if (!goalKey || grip.joints.Thumb.length !== 3) return;
    // 他の指を、触れたところまで閉じた姿勢にして、その指先を相手にする
    for (const k of FINGER_KEYS.slice(1)) {
      this._poseFinger(grip, k, e.gripFingers.includes(k) ? grip.stops[k] : 0);
    }
    const node = (n) => vrm.humanoid.getNormalizedBoneNode(`${side}${n}`);
    const d = node(`${goalKey}Distal`), m = node(`${goalKey}Intermediate`);
    if (!d || !m) return;
    const padOf = (a, b) => {
      const pa = a.getWorldPosition(new THREE.Vector3());
      return pa.addScaledVector(pa.clone().sub(b.getWorldPosition(_v1)), 0.7);
    };
    const goal = padOf(d, m);
    const nodes = grip.joints.Thumb.map((j) => j.node);
    const limits = FINGER_JOINTS.Thumb.map(([n]) =>
      getBoneLimit(`${side}${n}`)
    );
    const flex = grip.thumbFlex; // 握る前の姿勢で決めたもの(親指を動かしたあとの向きで決めると、ずれる)
    if (!flex) return;
    const at = (range, u) => range ? range[0] + (range[1] - range[0]) * u : 0;
    const apply = (c) => {
      nodes.forEach((n, i) => {
        const l = limits[i];
        // 付け根(0 番目)は x・y・z、その先の 2 つの関節は、手のひら側への曲げの軸(最大角の割合 c)
        if (i === 0) {
          n.quaternion.setFromEuler(
            _eul.set(
              at(l?.x, c[0]),
              at(l?.y, c[1]),
              at(l?.z, c[2]),
              l?.order ?? "XYZ",
            ),
          );
        } else {
          n.quaternion.setFromAxisAngle(flex[i].axis, flex[i].max * c[2 + i]);
        }
      });
      nodes[0].updateMatrixWorld(true);
    };
    const U3 = [0, 1 / 3, 2 / 3, 1], U5 = [0, 0.25, 0.5, 0.75, 1];
    const cands = [];
    for (const a of U3) {
      for (const b of U3) {
        for (const c of U3) {
          for (const x of U5) {
            for (const z of U5) {
              const prm = [a, b, c, x, z]; // 付け根の x・y・z、第 2 関節・第 1 関節の曲げ
              apply(prm);
              const tip = padOf(nodes[2], nodes[1]);
              cands.push([Math.abs(tip.distanceTo(goal) - THUMB_PAD_GAP), prm]);
            }
          }
        }
      }
    }
    cands.sort((p, q) => p[0] - q[0]);
    // 上位の候補ごとに、閉じていって止まった姿勢の指先の腹が、相手の指先の腹にどれだけ近いかを比べる
    // (最後の姿勢が良くても、そこへ行く途中で物にぶつかって止まるものがあるため)
    let best = null;
    for (const [, prm] of cands.slice(0, THUMB_CANDIDATES)) {
      apply(prm);
      grip.joints.Thumb.forEach((j, i) => j.full.copy(nodes[i].quaternion));
      const stop = sweep("Thumb");
      this._poseFinger(grip, "Thumb", stop);
      // 近さが同じくらいなら、指の関節をよく曲げた(自然な握りの)ほうを選ぶ
      const gap =
        Math.abs(padOf(nodes[2], nodes[1]).distanceTo(goal) - THUMB_PAD_GAP) +
        0.004 * (2 - prm[3] - prm[4]);
      if (!best || gap < best.gap) {
        best = { gap, prm };
      }
    }
    if (best) {
      apply(best.prm);
      grip.joints.Thumb.forEach((j, i) => j.full.copy(nodes[i].quaternion));
    }
    grip.joints.Thumb.forEach((j) => j.node.quaternion.copy(j.base));
    nodes[0].updateMatrixWorld(true);
  }

  /** 握る前の指の姿勢と、いっぱいに曲げた姿勢を、関節ごとに控える */
  _initGrip(vrm, chain) {
    const side = IK_CHAINS[chain].side;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    const flexEnd = (r) => {
      const [lo, hi] = r ?? [0, 0];
      return Math.abs(lo) > Math.abs(hi) ? lo : hi; // 曲げる側の端
    };
    const joints = {};
    const thumbFlex = this._thumbFlex(vrm, side);
    const thumbDir = this._thumbGripDirections(vrm, side, thumbFlex);
    for (const key of FINGER_KEYS) {
      joints[key] = FINGER_JOINTS[key].map(([name], i) => {
        const node = vrm.humanoid.getNormalizedBoneNode(`${side}${name}`);
        if (!node) return null;
        const limit = getBoneLimit(`${side}${name}`);
        const r = GRIP_RATIO[key][i];
        const end = (range, dir) =>
          (dir === 0 ? 0 : range?.[dir > 0 ? 1 : 0] ?? 0) * r;
        const full = key === "Thumb"
          // 親指の付け根(0 番目)は自由に動く。その先の 2 つの関節は、手のひら側への曲げの軸で曲げる
          ? (i === 0 || !thumbFlex
            ? new THREE.Quaternion().setFromEuler(
              _eul.set(
                end(limit?.x, thumbDir[0]),
                end(limit?.y, thumbDir[1]),
                end(limit?.z, thumbDir[2]),
                limit?.order ?? "XYZ",
              ),
            )
            : new THREE.Quaternion().setFromAxisAngle(
              thumbFlex[i].axis,
              thumbFlex[i].max,
            ))
          : new THREE.Quaternion().setFromEuler(
            _eul.set(0, 0, flexEnd(limit?.z) * r * flip, limit?.order ?? "XYZ"),
          );
        return { node, base: node.quaternion.clone(), full };
      }).filter(Boolean);
    }
    return {
      amount: 0,
      joints,
      thumbFlex,
      stops: Object.fromEntries(FINGER_KEYS.map((k) => [k, 1])),
      dirty: true,
      stamp: 0,
    };
  }

  /** 握りをやめて、握る前の指の姿勢に戻す */
  _clearGrip(vrm, e) {
    if (!e.grip) return;
    for (const list of Object.values(e.grip.joints)) {
      for (const j of list) j.node.quaternion.copy(j.base);
    }
    e.grip = null;
    vrm.scene.updateMatrixWorld(true);
  }

  _poseFinger(grip, key, t) {
    for (const j of grip.joints[key]) {
      j.node.quaternion.copy(j.base).slerp(j.full, t);
    }
    grip.joints[key][0]?.node.updateMatrixWorld(true);
  }

  /**
   * 指ごとに、閉じていって最初に触れる所(0〜1)を調べる。触れる相手は、体の表面(自分の腕は除く)・床・置いた物。
   * 手が動いたとき(離したときや手のひらを回したとき)は、調べ直す。
   */
  _computeGripStops(vrm, chain, e) {
    const grip = e.grip;
    const side = IK_CHAINS[chain].side;
    vrm.scene.updateMatrixWorld(true);
    const sets = collectFingerPoints(vrm, chain, FINGER_KEYS);
    const bodySurface = this._surfaces(vrm) ?? [];
    const mats = bodySurface.map((b) =>
      b.node && b.offset
        ? new THREE.Matrix4().multiplyMatrices(b.node.matrixWorld, b.offset)
        : b.bone.matrixWorld
    );
    const p = new THREE.Vector3();
    const run = (inside) => {
      // 指の点(key の指、骨 b の i 番目)が、何かに入っているか
      const hitAt = (node, pts, i) => {
        p.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(node.matrixWorld);
        if (p.y < -GRIP_MARGIN) return true; // 床
        for (let k = 0; k < bodySurface.length; k++) {
          if (!bodySurface[k].other && isOwnPart(bodySurface[k].name, side)) {
            continue;
          }
          if (
            bodySurface[k].shape.calculateCollision(mats[k], p, 0, _dir) <
              -GRIP_MARGIN
          ) return true;
        }
        return !!inside?.(p);
      };
      const strideOf = (pts) =>
        3 * Math.max(1, Math.floor(pts.length / 3 / GRIP_POINTS));
      // 開いた姿勢で、もう何かに入っている点。握り始めの接触(手を物に押し当てているなど)は、止める理由にしない
      const skip = {};
      for (const key of FINGER_KEYS) {
        if (!sets?.[key] || !e.gripFingers.includes(key)) continue;
        this._poseFinger(grip, key, 0);
        skip[key] = new Set();
        sets[key].forEach(({ node, pts }, b) => {
          for (let i = 0; i < pts.length; i += strideOf(pts)) {
            if (hitAt(node, pts, i)) skip[key].add(b * 1e6 + i);
          }
        });
      }
      const collides = (key) => {
        const ignore = skip[key];
        let b = 0;
        for (const { node, pts } of sets?.[key] ?? []) {
          for (let i = 0; i < pts.length; i += strideOf(pts)) {
            if (ignore?.has(b * 1e6 + i)) continue;
            if (hitAt(node, pts, i)) return true;
          }
          b++;
        }
        return false;
      };
      // 指を閉じていき、最初に触れる所(0〜1)を返す
      const sweep = (key) => {
        let lo = 0, hi = -1;
        for (let i = 1; i <= GRIP_STEPS; i++) {
          this._poseFinger(grip, key, i / GRIP_STEPS);
          if (collides(key)) {
            hi = i / GRIP_STEPS;
            break;
          }
          lo = i / GRIP_STEPS;
        }
        if (hi < 0) return 1;
        for (let i = 0; i < GRIP_BISECT; i++) {
          const mid = (lo + hi) / 2;
          this._poseFinger(grip, key, mid);
          if (collides(key)) hi = mid;
          else lo = mid;
        }
        return lo;
      };
      // 親指は、他の指が閉じた姿勢が決まってから、その指先へ向かい合わせるので、最後にする
      for (const key of [...FINGER_KEYS.slice(1), "Thumb"]) {
        if (!sets?.[key] || !e.gripFingers.includes(key)) {
          grip.stops[key] = 1;
          continue;
        }
        if (key === "Thumb") this._fitThumb(vrm, chain, e, sweep);
        grip.stops[key] = sweep(key);
      }
    };
    const withObjects = this._callbacks.withObjectTest;
    if (withObjects) withObjects(run);
    else run(null);
    grip.dirty = false;
    grip.stamp = performance.now();
  }

  /** 握りの姿勢を、指の関節に書く。vrm.update の前に呼ぶ */
  _applyGrip(vrm, chain, e) {
    const grip = e.grip;
    if (!grip) return;
    if (grip.dirty && performance.now() - grip.stamp > GRIP_INTERVAL) {
      this._computeGripStops(vrm, chain, e);
    }
    for (const key of FINGER_KEYS) {
      let t = 0;
      if (e.gripFingers.includes(key)) {
        const want = key === "Thumb"
          ? grip.amount * (1 - e.gripSpread)
          : grip.amount;
        t = Math.min(want, grip.stops[key]);
      }
      this._poseFinger(grip, key, t);
    }
  }

  /**
   * 手の骨(手のひら・甲・掌底。指は除く)の頂点のうち、点 center の近くのものの世界座標。3 つずつ並べた配列
   */
  _handBodyPoints(vrm, chain, center) {
    const spec = IK_CHAINS[chain];
    const raw = vrm.humanoid.getRawBoneNode(`${spec.side}Hand`);
    if (!raw) return [];
    const armRoot = vrm.humanoid.getRawBoneNode(`${spec.side}UpperArm`);
    const inArm = (b) => {
      for (let n = b; n; n = n.parent) if (n === armRoot) return true;
      return false;
    };
    const out = [];
    const v = new THREE.Vector3();
    vrm.scene.traverse((o) => {
      if (!o.isSkinnedMesh) return;
      const si = o.geometry.attributes.skinIndex,
        sw = o.geometry.attributes.skinWeight;
      if (!si || !sw) return;
      // 手の骨が最も強い頂点は、メッシュごとに 1 回だけ探して覚える(毎回全頂点を調べると重い)
      this._handVertices ??= new WeakMap();
      let ids = this._handVertices.get(o)?.[spec.side];
      if (!ids) {
        ids = [];
        for (let i = 0; i < si.count; i++) {
          let best = 0, bw = -1;
          for (let k = 0; k < 4; k++) {
            const w = sw.getComponent(i, k);
            if (w > bw) {
              bw = w;
              best = si.getComponent(i, k);
            }
          }
          const bone = o.skeleton.bones[best];
          if (
            bone === raw ||
            (/roll/i.test(bone.name) && /hand/i.test(bone.name) &&
              inArm(bone))
          ) ids.push(i);
        }
        const per = this._handVertices.get(o) ?? {};
        per[spec.side] = ids;
        this._handVertices.set(o, per);
      }
      if (!ids.length) return;
      o.skeleton.update();
      for (const i of ids) {
        o.getVertexPosition(i, v).applyMatrix4(o.matrixWorld);
        if (v.distanceToSquared(center) <= REFINE_RADIUS * REFINE_RADIUS) {
          out.push(v.x, v.y, v.z);
        }
      }
    });
    return out;
  }

  /** 手の骨の頂点と触れる面のメッシュの、面の向きに沿った隙間(正)・食い込み(負)の最小。測れなければ null */
  _contactGap(vrm, chain, e) {
    const meshes = this._callbacks.getContactMeshes?.(vrm);
    if (!meshes?.length) return null;
    vrm.humanoid.update?.();
    vrm.scene.updateMatrixWorld(true);
    const index = new ContactIndex(e.target, REFINE_RADIUS);
    index.addMeshes(
      meshes,
      (mesh, a, b, c) =>
        isArmHit(vrm, chain, { object: mesh, face: { a, b, c } }),
    );
    if (!index.size) return null;
    const pts = this._handBodyPoints(vrm, chain, e.target);
    const p = new THREE.Vector3();
    let gap = Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      p.set(pts[i], pts[i + 1], pts[i + 2]);
      gap = Math.min(gap, index.gapAlong(p, e.normal));
    }
    return Number.isFinite(gap) ? gap : null;
  }

  /**
   * 置いたあとの仕上げ。手の骨の実際のメッシュが、触れる面のメッシュにぴったり触れる(隙間も食い込みもない)ように、
   * 目標点を面の向きに沿って寄せて、解き直す。当たり判定の形(メッシュより数 mm 内側)や、解く途中の余裕で残る隙間・食い込みをなくす
   */
  _refineContact(vrm, chain, e) {
    const id = e.refineId = (e.refineId ?? 0) + 1;
    const reattach = () => {
      // 置いたときに体につけなかった目標(床や壁・物)は、解いたあとの姿勢で体の表面に重なっても、体につけ直さない
      // (床に寝たとき、床の目標が自分の背中の表面になり、自分に触れる目標と取り違えて、立つ→寝るを繰り返してしまう)
      if (!e.anchor) return;
      this._attach(vrm, chain, e);
      if (e.anchor && e.fingerBase) e.anchor.b0 = e.fingerBase.clone();
    };
    const finish = () => {
      reattach();
      this._callbacks.onChange?.();
    };
    // 髪の上に置いたときは、面に寄せない(髪は動くので、寄せると、髪を避けて肌まで沈む)
    if (e.keepAsPlaced) return finish();
    // 足を残して解く目標は、寄せない(体の当たりで数 cm 残るときに寄せると、目標だけが靴の中へ進み、解き直しを繰り返す)
    if (!e.normal || e.part === "fingers" || this._plantedNow(vrm, e)) {
      return finish();
    }
    // 置き直し・ドラッグ・解除などで id が変わったら、そこで中止する
    const start = e.target.clone();
    let best = { gap: Infinity, target: start };
    let stall = 0;
    const step = (i) => {
      if (e.refineId !== id || !e.enabled) return;
      const gap = i < REFINE_ITERATIONS
        ? this._contactGap(vrm, chain, e)
        : null;
      // 手が面に届かないまま、目標だけが寄せ続けられると、隙間が縮まらないまま目標が体から離れていく。
      // 隙間が縮まらない回が続いたら、いちばん隙間が小さかった所に戻して終える
      if (gap !== null && Math.abs(gap) > REFINE_TOLERANCE) {
        stall = Math.abs(gap) < best.gap * 0.98 || i === 0 ? 0 : stall + 1;
        if (stall >= REFINE_STALL) {
          e.target.copy(best.target);
          e.marker.position.copy(e.target);
          this._ensurePoints(vrm, chain, e);
          solveChains(
            vrm,
            [{ ...this._goal(chain, e), planted: this._plantedNow(vrm, e) }],
            this._surfaces(vrm) ?? null,
          );
          return finish();
        }
      }
      if (gap !== null && Math.abs(gap) < best.gap) {
        best = { gap: Math.abs(gap), target: e.target.clone() };
      }
      if (gap === null || Math.abs(gap) <= REFINE_TOLERANCE) return finish();
      e.target.addScaledVector(e.normal, -gap * 0.85);
      e.marker.position.copy(e.target);
      this._ensurePoints(vrm, chain, e);
      solveChains(
        vrm,
        [{ ...this._goal(chain, e), planted: this._plantedNow(vrm, e) }],
        this._surfaces(vrm) ?? null,
      );
      reattach(); // 毎回つけ直さないと、体についた目標点が古い位置へ引き戻される
      setTimeout(() => step(i + 1), 0);
    };
    setTimeout(() => step(0), 0);
  }

  /**
   * その体の当たり判定に、同じシーンにいる他のモデルの体の当たり判定を足したもの(他のモデルのものには other を付ける)。
   * 腕が、自分だけでなく、そばにいる他のモデルの体にも食い込まないようにし、他のモデルの体に置いた目標を、その体に合わせて動かすのに使う。
   */
  _surfaces(vrm) {
    const s = this._surfacesRaw(vrm);
    if (s) {
      s.floorY = this._lying(vrm)
        ? vrm.scene.userData.ikFloorY
        : vrm.scene.position.y; // 床(物の上に立つときは、その高さ。体を横たえているときは、横たえる前の高さ)
    }
    if (s) s.grids = this._frameGrids ?? null; // 置いた物の球(solveCore が、腕や脚の通り抜けを防ぐのに使う)
    return s;
  }

  _surfacesRaw(vrm) {
    const own = this._callbacks.getBodySurface?.(vrm);
    const others = (this._callbacks.getOtherVrms?.(vrm) ?? [])
      .map((v) => this._callbacks.getBodySurface?.(v))
      .filter((a) => a?.length);
    if (!others.length) return own;
    const cache = this._surfaceCache?.get(vrm);
    if (
      cache && cache.own === own && cache.others.length === others.length &&
      cache.others.every((a, i) => a === others[i])
    ) return cache.merged;
    this._otherTags ??= new WeakMap();
    const tagged = (entry) => {
      let t = this._otherTags.get(entry);
      if (!t) {
        t = { ...entry, other: true };
        this._otherTags.set(entry, t);
      }
      return t;
    };
    const merged = [...(own ?? []), ...others.flatMap((a) => a.map(tagged))];
    (this._surfaceCache ??= new Map()).set(vrm, { own, others, merged });
    return merged;
  }

  /**
   * 体の点を、モデルの上の点に決める。
   * @param {{bone: string, point: THREE.Vector3, normal: THREE.Vector3}} from bone: 正規化ボーンの名前、point・normal: 世界座標の点と体の外向き
   */
  setBodyFrom(vrm, chain, from) {
    const node = vrm.humanoid.getNormalizedBoneNode(from.bone);
    if (!node || !IK_CHAINS[chain]?.body) return false;
    vrm.scene.updateMatrixWorld(true);
    const leg = LEG_END_BONE.exec(from.bone);
    const prev = this.bodyRoute(vrm);
    // 選んだ点を、骨の座標で覚える。脚の点を選んだときも、マーカーを出して、選べたことが分かるようにする
    const inv = node.matrixWorld.clone().invert();
    const old = bodyFrom.get(vrm);
    old?.marker?.parent?.remove(old.marker);
    const marker = new THREE.Mesh(
      this._geometry,
      new THREE.MeshBasicMaterial({
        color: IK_CHAINS[chain].color,
        depthTest: false,
        transparent: true,
        opacity: 0.8,
      }),
    );
    marker.renderOrder = 999;
    marker.scale.setScalar(0.6);
    const p = from.point.clone().applyMatrix4(inv);
    marker.position.copy(p);
    node.add(marker);
    // お尻の点か: 腰か太ももの付け根で、腰の中心より後ろ・少し下にある点
    const hipsNode = vrm.humanoid.getNormalizedBoneNode("hips");
    hipsNode.updateWorldMatrix(true, false);
    const hp = from.point.clone().applyMatrix4(
      hipsNode.matrixWorld.clone().invert(),
    );
    const butt = /^(hips|leftUpperLeg|rightUpperLeg)$/.test(from.bone) &&
      // VRM0 はローカルの前後(z)が逆なので、VRM1 の向きに揃えてから「後ろ」かを見る
      hp.z * (vrm.meta?.metaVersion === "0" ? -1 : 1) < 0.02 &&
      hp.y < -0.03 && hp.y > -0.25; // 腰(ほぼ腰の高さ)は、お尻ではない
    bodyFrom.set(vrm, {
      butt,
      bone: from.bone,
      p,
      n: snapTrunkNormal(
        from.bone,
        from.normal.clone().transformDirection(inv),
      ),
      marker,
    });
    const cur = this._chains(vrm)?.[chain];
    if (cur) this._noteSit(vrm, chain, cur); // 先に目標があるときも、座る点かどうかを決め直す
    // 膝・足裏・つま先の点だけ、足の鎖(足の回転を扱える、調整済みの仕組み)へつなぐ。
    // すね(ふくらはぎ)は範囲が広く足の鎖では扱えないので、自動では切り替えず体の鎖で解く
    let routePart = null;
    if (leg) {
      routePart = from.bone.endsWith("Toes") ? "toe" : "sole";
      if (leg[2] === "LowerLeg") {
        const knee = node.getWorldPosition(new THREE.Vector3());
        const ankle = vrm.humanoid.getNormalizedBoneNode(`${leg[1]}Foot`)
          ?.getWorldPosition(new THREE.Vector3());
        const t = ankle
          ? from.point.clone().sub(knee).dot(ankle.clone().sub(knee)) /
            ankle.distanceToSquared(knee)
          : 0;
        routePart = t < BODY_KNEE_T ? "knee" : null;
      }
    }
    if (routePart) {
      const foot = `${leg[1]}Foot`;
      const part = routePart;
      if (prev !== foot && prev !== "body") this.setEnabled(vrm, prev, false);
      this.setEnabled(vrm, "body", false);
      this._routes.set(vrm, foot);
      const e = this._chains(vrm)?.[foot];
      if (e) this.setPart(vrm, foot, part);
      else (this._pending[foot] ??= {}).part = part;
      this._callbacks.onChange?.();
      return true;
    }
    if (prev !== "body") this.setEnabled(vrm, prev, false);
    this._routes.delete(vrm);
    this.setPart(vrm, chain, "pick");
    const e = this._chains(vrm)?.[chain];
    if (e) {
      e.handPoints = null;
      // 止めているときは、姿勢を動かさない(向きを選ぶ処理が、その場で解くため)
      if (e.enabled) this.endFollow(vrm, chain);
    }
    this._callbacks.onChange?.();
    return true;
  }

  /** 体の点の選択が、いま使っている鎖(脚の点を選んだときは、足の鎖) */
  bodyRoute(vrm) {
    return this._routes.get(vrm) ?? "body";
  }

  /** 体の点の選択を、体の鎖(お尻・背中・選んだ点)へ戻す。脚の点でつないでいた足の鎖は、止める */
  clearBodyRoute(vrm) {
    const prev = this.bodyRoute(vrm);
    if (prev === "body") return;
    this.setEnabled(vrm, prev, false);
    this._routes.delete(vrm);
  }

  hasBodyFrom(vrm) {
    return bodyFrom.has(vrm);
  }

  /** 面に触れさせる手の部位を変える(HAND_PARTS のキー)。接触の点を取り直して、向きを選び直す */
  setPart(vrm, chain, part) {
    if (!partTable(chain)[part]) return;
    const placed = this._chains(vrm)?.[chain];
    if (placed) placed.armOnly = false;
    (this._pending[chain] ??= {}).part = part; // 目標点がまだ無くても覚えて、次に置くときに使う
    const e = this._chains(vrm)?.[chain];
    if (IK_CHAINS[chain].foot || IK_CHAINS[chain].body) {
      if (!e || e.part === part) return;
      const limbChange = IK_CHAINS[chain].body ||
        limbPart(chain, e.part) || limbPart(chain, part);
      e.part = part;
      if (limbChange) {
        e.handPoints = null;
        // 膝・すねは、メッシュの接触点を取り直す(止めているときは、姿勢を動かさない)
        if (e.enabled) this.endFollow(vrm, chain);
      }
      this._callbacks.onChange?.();
      return;
    }
    if (!e || !HAND_PARTS[part] || e.part === part) return;
    const was = e.part;
    if (part === "fingers") this._clearGrip(vrm, e); // 指で触れるときは、握りは使わない
    e.part = part;
    if (part === "fingers") this._prepareFingers(vrm, chain, e);
    else if (was === "fingers") this._restoreFingers(vrm, e);
    this.endFollow(vrm, chain);
    this._callbacks.onChange?.();
  }

  /** 指で触れるときの、触れる指を決める(FINGER_KEYS のうち 1 本以上) */
  setFingers(vrm, chain, keys) {
    const e = this._chains(vrm)?.[chain];
    const next = FINGER_KEYS.filter((k) => keys.includes(k));
    if (next.length) (this._pending[chain] ??= {}).fingers = next;
    if (!e || !next.length || next.join() === e.fingers.join()) return;
    e.fingers = next;
    if (e.part === "fingers") {
      this._prepareFingers(vrm, chain, e);
      this.endFollow(vrm, chain);
    }
    this._callbacks.onChange?.();
  }

  /** 目標点を置く前に選んだ部位・指(なければ空) */
  getPending(chain) {
    return this._pending[chain] ?? {};
  }

  /** 新しく置いた目標点に、置く前に選んでおいた部位・指を使う */
  applyPending(vrm, chain) {
    const p = this._pending[chain];
    const e = this._chains(vrm)?.[chain];
    if (!p || !e) return;
    if (p.fingers) e.fingers = [...p.fingers];
    if (p.part && p.part !== e.part) this.setPart(vrm, chain, p.part);
  }

  getTarget(vrm, chain) {
    const e = this._chains(vrm)?.[chain];
    return e
      ? {
        position: e.target,
        part: e.part,
        fingers: e.fingers,
        normal: e.normal,
        roll: e.roll,
        fingerBase: e.fingerBase,
        enabled: e.enabled,
      }
      : null;
  }

  setEnabled(vrm, chain, enabled) {
    const e = this._chains(vrm)?.[chain];
    if (!e) return;
    e.enabled = !!enabled;
    if (e.enabled) this._resetSolveState(vrm, e, true);
    this._refreshMarkers();
    this._callbacks.onChange?.();
  }

  /** 入れ直し・置き直しのとき、前の解き方の記憶(止まった判定・立ち位置を決めた印・行き来の検出)を捨てる。残っていると、同じ場所に置き直しても動かない */
  _resetSolveState(vrm, e, keepStance = false) {
    e.plan = null;
    if (!keepStance) e.stanceKey = undefined; // 入れ直しだけなら、いま決めた立ち位置は変えない(解き直して体が回るのを防ぐ)
    e.retryKey = null;
    e.stuck = 0;
    this._guards.delete(vrm);
  }

  remove(vrm, chain) {
    const chains = this._chains(vrm);
    const e = chains?.[chain];
    if (!e) return;
    this._threeScene.remove(e.marker);
    e.marker.material.dispose();
    delete chains[chain];
    this._callbacks.onChange?.();
  }

  clear(vrm) {
    for (const chain of Object.keys(IK_CHAINS)) this.remove(vrm, chain);
  }

  /** 読み込み直しなどでモデルが無くなったとき、そのモデルの目標点とマーカーを捨てる */
  forget(vrm) {
    this.clear(vrm);
    this._states.delete(vrm);
    // モデルごとに覚えている姿勢の基準(腰の曲げ・しゃがみ、選んだ体の点)も捨てる。同じモデルを使い回しても、最初と同じ状態から始まる
    const hips = vrm.humanoid?.getNormalizedBoneNode("hips");
    if (hips) hipBendState.delete(hips);
    bodyFrom.delete(vrm);
    _footCache.delete(vrm);
    _shinCache.delete(vrm);
    _scaleCache.delete(vrm);
    forgetSkinCull(vrm.scene);
    // 横たわる・起き上がるときの記憶など、モデルに付けた IK の状態(ik で始まるキー)
    const u = vrm.scene.userData;
    for (const key of Object.keys(u)) if (key.startsWith("ik")) delete u[key];
  }

  /** 編集中のモデルのマーカー(クリック判定用) */
  activeMarkers() {
    const chains = this._activeVrm && this._chains(this._activeVrm);
    if (!chains) return [];
    return Object.entries(chains).filter(([, e]) => e.enabled).map((
      [chain, e],
    ) => ({
      chain,
      marker: e.marker,
    }));
  }

  /** 有効な目標点に向けて、手足を解く。vrm.update の前に呼ぶ(正規化ボーンの回転を書き換えるため)。複数あれば、体幹を共有して同時に解く */
  apply(vrm) {
    const chains = this._chains(vrm);
    if (!chains) return;
    const active = Object.entries(chains).filter(([, e]) => e.enabled);
    const full = active.filter(([, e]) => !e.armOnly);
    if (full.length) this._applyFull(vrm, full);
    // 腕だけで解く目標は、体が決まったあとで
    for (const [chain, e] of active) {
      if (!e.armOnly || !e.normal) continue;
      this._reachWithArm(vrm, chain, e);
      this._applyGrip(vrm, chain, e);
    }
  }

  /** 体幹や足も使う解き方 */
  _applyFull(vrm, enabled) {
    // 動きが行ったり来たりして止まらない(ぷるぷる)ときは、目標が変わるまで、体を動かすのをやめる
    const guard = this._guard(vrm, enabled);
    // 何も変わっていなければ(目標も姿勢も、前回の結果のまま)、解いても同じなので、何もしない
    const sig = this._signature(vrm, enabled);
    if (guard.sigAfter === sig && guard.sigBefore === sig) return;
    // めり込みを戻した姿勢は、解き直さない(解くと、また足が床の下へ伸びて、繰り返しになる)
    if (guard.sigSettled === sig) return;
    guard.sigSettled = null;
    guard.sigBefore = sig;
    const canMove = this.walk && !guard.frozen;
    const floorY = vrm.scene.position.y;
    this._frameGrids =
      this._callbacks.getObstacles?.(vrm)?.grids?.filter((g) =>
        g.box.max.y >= floorY + STANCE_LOW
      ) ?? null;
    const t0 = this._pose(vrm);
    const sceneBefore = [
      vrm.scene.position.clone(),
      vrm.scene.quaternion.clone(),
    ];
    let pending = this._solveAll(vrm, enabled, canMove);
    // 解いても姿勢が変わらなくなったとき(落ち着いたとき)、手と足を同時に指定していて、届かない目標が残るなら、初期姿勢から解き直してみる
    if (
      canMove && !pending && this._signature(vrm, enabled) === sig
    ) {
      pending = this._retryTogether(vrm, enabled, canMove) || pending;
    }
    // 全身が、他のモデルの体を突き抜けていれば、押し出して、手足を解き直す
    if (canMove && this._depenetrate(vrm, enabled)) {
      pending = this._solveAll(vrm, enabled, false) || pending;
    }
    // 体を床に付けたら、めり込んだ部位を戻す(手足の置き直しが済んでから)
    // IK が落ち着く(解いても姿勢が変わらない)まで待つ。落ち着かないときも、一定の回数で仕上げる
    guard.frames = (guard.frames ?? 0) + 1;
    // 接地の持ち上げが増え続けるときは、解くたびに体が下がり、持ち上げられ、また下がる(体が流れる)。待たずに、すぐ戻す
    const lift = vrm.scene.userData.groundLift || 0;
    const lifting = lift > (guard.lift ?? 0) + 0.005;
    guard.lift = lift;
    const settled = !pending &&
      (this._signature(vrm, enabled) === sig || lifting ||
        guard.frames >= SETTLE_FRAMES) &&
      this._settleBody(vrm, enabled);
    // 歩く・寝るなどで、モデルの位置や向きが変わったら知らせる(オブジェクトタブの数値を合わせるため)
    if (
      vrm.scene.position.distanceToSquared(sceneBefore[0]) > 1e-10 ||
      vrm.scene.quaternion.angleTo(sceneBefore[1]) > 1e-5
    ) this._callbacks.onSceneMoved?.(vrm);
    this._watchMotion(vrm, guard, t0);
    // 届いていない目標の「初期姿勢から解き直す」が、まだ残っていれば、次のフレームも続ける
    guard.sigAfter = pending ? null : this._signature(vrm, enabled);
    if (settled) {
      guard.sigSettled = guard.sigAfter;
      guard.frames = 0;
    }
  }

  /** 体の点を床(接地の高さ)に付けているとき、触れる面を床に置いて、めり込んだ部位を戻す */
  _settleBody(vrm, enabled) {
    const body = enabled.find(([chain, e]) =>
      IK_CHAINS[chain].body && e.normal?.y > 0.7 && !this._ownAnchor(vrm, e)
    );
    if (!body) return false;
    const [chain, e] = body;
    const u = vrm.scene.userData;
    const floor = 0; // 接地の機能と同じ床(モデルの原点は、寝かせると床の高さではなくなる)
    if (Math.abs(e.target.y - floor) > 0.03) return false; // 椅子などの上は、そのまま
    const groups = this._callbacks.getGroundGroups?.(vrm);
    const end = groups && getEndPoint(vrm, chain, e.part);
    if (!end) return false;
    vrm.scene.position.y -= u.groundLift || 0; // 持ち上げはやめて、腰の高さで合わせる
    u.groundLift = 0;
    // 座るときは、解いた上体の向きを変えない(胴を曲げて戻すと、前かがみや寝た姿勢になる)
    const sitting = e.part === "seat" ||
      (e.part === "pick" && bodyFrom.get(vrm)?.sit);
    const fixed = new Set(sitting ? ["trunk"] : []);
    for (const [c] of enabled) {
      const { side, foot, body } = IK_CHAINS[c];
      if (!body) fixed.add(`${side}${foot ? "Leg" : "Arm"}`);
    }
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    // IK が届かなかったときも、まず触れる点を目標へ付けてから、突き抜けた部位を戻す(どの点でも同じ流れで解ける)
    const placed = this._placeOnTarget(vrm, e, end);
    // すねなどを選んだときは、選んだ点の周りだけを床に付け、その脚は曲げない(曲げると、触れる点が動く)
    const picked = e.part === "pick" ? bodyFrom.get(vrm)?.bone : null;
    const lowerLeg = picked && LEG_END_BONE.exec(picked);
    const arm = picked &&
      /^(left|right)(Shoulder|UpperArm|LowerArm|Hand)$/.exec(picked);
    const lock = new Set(
      lowerLeg ? [`${lowerLeg[1]}UpperLeg`, `${lowerLeg[1]}LowerLeg`] : arm
        ? [
          `${arm[1]}UpperArm`,
          ...(/Lower|Hand/.test(arm[2]) ? [`${arm[1]}LowerArm`] : []),
        ]
        : [],
    );
    // 腕を床へつくとき、立ったままだと体が床の下へ沈むなら、先に座る姿勢を作って、腕だけ解き直す
    const seated = arm
      ? this._seatFirst(vrm, enabled, chain, e, groups, picked, lock, flip)
      : false;
    if (seated) fixed.add("trunk");
    const contact = seated
      ? getEndPoint(vrm, chain, e.part).position
      : placed.position;
    settleOnFloor(vrm, {
      groups,
      contact,
      floor,
      fixed,
      lower: !!(lowerLeg || arm),
      lock,
      radius: lowerLeg || arm ? 0.05 : undefined,
      clamp: (node, name) => clampToLimit(node, name, flip),
    });
    hipBendState.delete(vrm.humanoid.getNormalizedBoneNode("hips"));
    return true;
  }

  /**
   * 体を床に付けたあとの、体のいちばん低い点の沈み(m)。0 なら沈んでいない
   * (持ち上げは、いったんやめて測る)
   */
  _sinkAfterSettle(
    vrm,
    _enabled,
    chain,
    e,
    groups,
    _picked,
    lock,
    flip,
    fixed,
  ) {
    const end = getEndPoint(vrm, chain, e.part);
    const placed = this._placeOnTarget(vrm, e, end);
    settleOnFloor(vrm, {
      groups,
      contact: placed.position,
      floor: 0,
      fixed,
      lower: true,
      lock,
      radius: 0.05,
      clamp: (node, name) => clampToLimit(node, name, flip),
    });
    const low = this._callbacks.getLowestY?.(vrm) ?? 0;
    return Math.max(0, vrm.scene.userData.groundLift || 0, -low);
  }

  /**
   * 腕(を床へ付けるとき)、立ったままだと体が床の下へ沈む(接地で全身が持ち上がる)なら、座る姿勢を先に作って、腕だけ解き直す。
   * 座る姿勢は、脚を前へ投げ出し、上体を後ろへ倒したもの(倒す角度は、いちばん沈まないものを選ぶ)。
   * @returns {boolean} 座る姿勢に変えたとき true
   */
  _seatFirst(vrm, enabled, chain, e, groups, picked, lock, flip) {
    const hips = vrm.humanoid.getNormalizedBoneNode("hips");
    if (!hips || !groups) return false;
    const fixed = new Set();
    for (const [c] of enabled) {
      const { side, foot, body } = IK_CHAINS[c];
      if (!body) fixed.add(`${side}${foot ? "Leg" : "Arm"}`);
    }
    const standing = this._snapshot(vrm);
    const sink = (fix) =>
      this._sinkAfterSettle(
        vrm,
        enabled,
        chain,
        e,
        groups,
        picked,
        lock,
        flip,
        fix,
      );
    // 立ったままの沈み(すでに済ませた settle の続きではなく、いまの姿勢のまま測る)
    const base = sink(fixed);
    this._restoreSnapshot(vrm, standing);
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    if (base < SEAT_SINK) return false;
    let best = { sink: base, snap: standing };
    for (const lean of SEAT_LEANS) {
      this._restoreSnapshot(vrm, standing);
      const node = (n) => vrm.humanoid.getNormalizedBoneNode(n);
      for (const side of ["left", "right"]) {
        node(`${side}UpperLeg`).rotation.x = (lean - SEAT_HIP) * flip;
        node(`${side}LowerLeg`).rotation.x = SEAT_KNEE * flip;
      }
      node("hips").rotation.x = -lean * flip;
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      // 体のいちばん低いところを床へ(腰を平行移動する)
      const low = this._callbacks.getLowestY?.(vrm);
      if (low != null) {
        const world = hips.getWorldPosition(new THREE.Vector3());
        world.y += floorOf(vrm) - low;
        hips.position.copy(hips.parent.worldToLocal(world));
      }
      hipBendState.delete(hips);
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      // 腕だけ解く(腰・脚は動かさない)
      for (let i = 0; i < 4; i++) {
        if (!this._solveAll(vrm, enabled, false)) break;
      }
      const seatFixed = new Set([...fixed, "trunk"]);
      const s = sink(seatFixed);
      if (s < best.sink - 0.005) best = { sink: s, snap: this._snapshot(vrm) };
    }
    this._restoreSnapshot(vrm, best.snap);
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    return best.snap !== standing;
  }

  /**
   * 触れる点が目標から離れている・面の向きが床と合っていないとき、体ごと回して動かして、目標に付ける。
   * 手足は、このあとの戻し処理が直す。
   */
  _placeOnTarget(vrm, e, end) {
    const hips = vrm.humanoid.getNormalizedBoneNode("hips");
    const want = e.normal.clone().negate();
    const angle = end.palmNormal.angleTo(want);
    const off = Math.hypot(
      end.position.x - e.target.x,
      end.position.z - e.target.z,
    );
    if (!hips?.parent || (angle < 1.2 && off < 0.4)) return end;
    const delta = new THREE.Quaternion().setFromUnitVectors(
      end.palmNormal,
      want,
    );
    const at = hips.getWorldPosition(new THREE.Vector3());
    at.sub(end.position).applyQuaternion(delta).add(end.position);
    at.x += e.target.x - end.position.x;
    at.z += e.target.z - end.position.z;
    const parentQ = hips.parent.getWorldQuaternion(new THREE.Quaternion());
    const worldQ = hips.getWorldQuaternion(new THREE.Quaternion()).premultiply(
      delta,
    );
    hips.quaternion.copy(parentQ.invert().multiply(worldQ));
    hips.position.copy(hips.parent.worldToLocal(at));
    vrm.scene.updateMatrixWorld(true);
    vrm.humanoid.update?.();
    vrm.scene.updateMatrixWorld(true);
    return getEndPoint(vrm, e.chain ?? "body", e.part) ?? end;
  }

  /** 目標と、モデルの姿勢(全ボーンの回転・腰の位置・置き場所)、他のモデルの置き場所の指紋 */
  _signature(vrm, enabled) {
    const v = [];
    for (const [c, e] of enabled) {
      v.push(c, ...e.target.toArray(), e.roll ?? 0, e.part, e.normal ? 1 : 0);
      const from = IK_CHAINS[c].body && e.part === "pick"
        ? bodyFrom.get(vrm)
        : null;
      if (from) v.push(from.bone, ...from.p.toArray(), ...from.n.toArray());
    }
    const hm = vrm.humanoid;
    for (const name of Object.keys(hm.humanBones ?? {})) {
      const n = hm.getNormalizedBoneNode(name);
      if (n) v.push(...n.quaternion.toArray());
    }
    v.push(
      ...hm.getNormalizedBoneNode("hips").position.toArray(),
      ...this._pose(vrm),
    );
    for (const m of this._callbacks.getOtherPoses?.(vrm) ?? []) v.push(...m);
    return v.map((x) => (typeof x === "number" ? Math.round(x * 1e5) : x))
      .join();
  }

  /** モデルの置き場所(水平位置と向き) */
  _pose(vrm) {
    const p = vrm.scene.position, q = vrm.scene.quaternion;
    return [p.x, p.z, q.x, q.y, q.z, q.w];
  }

  _guard(vrm, enabled) {
    let g = this._guards.get(vrm);
    if (!g) {
      this._guards.set(vrm, g = { key: "", hist: [], flips: 0, frozen: false });
    }
    const key = enabled.map(([c, e]) => `${c}:${e.target.toArray().join()}`)
      .join("|");
    if (key !== g.key) {
      Object.assign(g, { key, hist: [], flips: 0, frozen: false, frames: 0 });
    }
    return g;
  }

  /**
   * 体の置き場所が、2 回前の置き場所に戻る動きが続いたら、行ったり来たりしているので、止める
   */
  _watchMotion(vrm, g, before) {
    const now = this._pose(vrm);
    const diff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
    if (diff(now, before) < 0.001) return; // 動いていない
    const prev2 = g.hist[g.hist.length - 2];
    g.flips = prev2 && diff(now, prev2) < 0.002
      ? g.flips + 1
      : Math.max(0, g.flips - 1);
    g.hist.push(before);
    if (g.hist.length > 4) g.hist.shift();
    if (g.flips >= 3) g.frozen = true;
  }

  /**
   * 体(胴・頭・腰・指定していない脚)が、他のモデルの体にどれだけ入り込んでいるか。腕は、手の IK が避けるので、ここでは見ない。
   * @returns {{depth: number, push: THREE.Vector3}} 最も深い入り込み(m)と、それを水平に押し出す移動量
   */
  _bodyHits(vrm, enabled, surfaces) {
    const hm = vrm.humanoid;
    const node = (n) => hm.getNormalizedBoneNode(n);
    const hips = node("hips");
    const out = { depth: 0, push: new THREE.Vector3() };
    if (!hips || !surfaces?.length) return out;
    const u = Math.min(
      1.5,
      Math.max(
        0.6,
        (hips.getWorldPosition(_v1).y - vrm.scene.position.y) / 0.9,
      ),
    );
    const placed = new Set(
      enabled.filter(([c]) => IK_CHAINS[c].foot).map(([c]) =>
        IK_CHAINS[c].side
      ),
    );
    // [骨, 次の骨(あれば、その中間), 半径]
    const parts = [
      ["hips", null, 0.13],
      ["spine", null, 0.12],
      ["chest", null, 0.13],
      ["upperChest", null, 0.12],
      ["neck", null, 0.06],
      ["head", null, 0.1],
    ];
    for (const side of ["left", "right"]) {
      if (placed.has(side)) continue; // 足を置いた脚は、その場に残す
      parts.push(
        [`${side}UpperLeg`, `${side}LowerLeg`, 0.08],
        [`${side}LowerLeg`, `${side}Foot`, 0.06],
        [`${side}Foot`, null, 0.05],
      );
    }
    const mats = surfaces.map((e) =>
      e.node && e.offset
        ? new THREE.Matrix4().multiplyMatrices(e.node.matrixWorld, e.offset)
        : e.bone.matrixWorld
    );
    for (const [a, b, r] of parts) {
      const na = node(a);
      if (!na) continue;
      const p = na.getWorldPosition(_v2);
      if (b && node(b)) p.lerp(node(b).getWorldPosition(_v3), 0.5);
      surfaces.forEach(({ shape }, i) => {
        const d = shape.calculateCollision(mats[i], p, r * u, _dir);
        if (d >= 0 || -d <= out.depth) return;
        out.depth = -d;
        // 押し出しは水平に。法線が上下に偏っているときは、入り込みを水平に換算する(行き過ぎないよう、換算は 3 倍まで)
        const h = Math.hypot(_dir.x, _dir.z);
        if (h > 1e-6) {
          out.push.set(_dir.x / h, 0, _dir.z / h).multiplyScalar(
            -d / Math.max(h, 0.33),
          );
        } else out.push.set(0, 0, 0);
      });
    }
    return out;
  }

  /** 体が他のモデルの体に入り込んでいれば、水平に押し出す。動かしたら true */
  _depenetrate(vrm, enabled) {
    const surfaces = this._surfaces(vrm)?.filter((e) => e.other);
    if (!surfaces?.length) return false;
    let moved = false;
    for (let iter = 0; iter < DEPENETRATE_ITERATIONS; iter++) {
      vrm.scene.updateMatrixWorld(true);
      const hit = this._bodyHits(vrm, enabled, surfaces);
      if (hit.depth < DEPENETRATE_MIN || hit.push.lengthSq() < 1e-10) break;
      hit.push.setLength(hit.push.length() + 0.002);
      vrm.scene.position.add(hit.push);
      moved = true;
    }
    if (moved) vrm.scene.updateMatrixWorld(true);
    return moved;
  }

  /** 目標が変わったら、両脚で解いた結果と途中の計算は捨てる(姿勢は戻さず、今の姿勢から解き直す) */
  _dropLegPlan(e) {
    e.legPlan = null;
    e.legJob = null;
  }

  /** 脚と腰の向き(作った姿勢が、そのあと手で変えられていないかを調べる) */
  _legPose(vrm) {
    return [
      "hips",
      "leftUpperLeg",
      "leftLowerLeg",
      "leftFoot",
      "rightUpperLeg",
      "rightLowerLeg",
      "rightFoot",
      "spine",
      "chest",
      "upperChest",
      "neck",
      "head",
      "leftUpperArm",
      "leftLowerArm",
      "leftHand",
      "rightUpperArm",
      "rightLowerArm",
      "rightHand",
    ]
      .flatMap((b) =>
        vrm.humanoid.getNormalizedBoneNode(b)?.quaternion.toArray() ?? []
      )
      .map((v) => v.toFixed(3)).join();
  }

  /**
   * 触る脚だけでは届かない、反対の脚への足の目標を、両脚をまとめて解く(ik-foot-on-body.js)。1 回の呼び出しで初期値を 1 つ進める
   * @param {{solved: object, before: object}} [fallback] 今の解き方でも近くまでは届いたとき。解けなければ、その姿勢(solved)にする
   * @returns {boolean|null} 解いている途中は true、解けたら(fallback の姿勢にしたときも)false、解けなければ null
   */
  _planLeg(vrm, chain, e, fallback) {
    if (!e.legJob || e.legJob.key !== ownKey(e)) {
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      this._followAnchor(e);
      const limb = !!limbPart(chain, e.part);
      const c = prepare(vrm, [{ chain, part: e.part }])?.chains[0];
      if (!c || !e.normal) return null;
      const hips = vrm.humanoid.getNormalizedBoneNode("hips");
      const support = vrm.humanoid.getNormalizedBoneNode(
        `${IK_CHAINS[chain].side === "left" ? "right" : "left"}Foot`,
      );
      e.legJob = {
        key: ownKey(e),
        fallback,
        // 解き始めの腰の位置と立つ足の位置。解いている間に姿勢が動いても、ここを基準にする
        hips: hips.position.clone(),
        planted: support.getWorldPosition(new THREE.Vector3()),
        steps: planFootOnBody({
          vrm,
          side: IK_CHAINS[chain].side,
          limb,
          contact: {
            node: c.pointNode,
            local: c.palmLocal.clone(),
            normal: c.normalLocal.clone(),
          },
          target: {
            bone: e.anchor.name,
            position: e.target.clone(),
            normal: e.normal.clone(),
          },
          surfaces: this._surfaces(vrm),
        }),
      };
    }
    const { done, value } = e.legJob.steps.next();
    if (!done) return true;
    const missed = e.legJob.fallback;
    const start = e.legJob;
    e.legJob = null;
    // 近づいただけの解は、今の解き方でも近くまで届いた姿勢(missed)があれば、そちらを採る
    if (!value || (value.near && missed)) {
      if (!missed) return null;
      this._restoreSnapshot(vrm, missed.solved);
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      this._followAnchor(e);
      e.legPlan = {
        key: ownKey(e),
        pose: this._legPose(vrm),
        before: missed.before,
      };
      return false;
    }
    const before = this._snapshot(vrm);
    const hips = vrm.humanoid.getNormalizedBoneNode("hips");
    const support = vrm.humanoid.getNormalizedBoneNode(
      `${IK_CHAINS[chain].side === "left" ? "right" : "left"}Foot`,
    );
    const planted = start.planted.clone();
    hips.position.copy(start.hips); // 解いた姿勢は、解き始めの腰の位置を前提にしている
    value.apply();
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    // 立つときは、立つ足を元の場所へ。座るときは、体のいちばん低いところを床へ(どちらも、腰を平行移動する)
    const world = hips.getWorldPosition(new THREE.Vector3());
    if (value.sit) {
      const low = this._callbacks.getLowestY?.(vrm) ?? null;
      if (low !== null) world.y += floorOf(vrm) - low;
    } else {
      world.add(planted.sub(support.getWorldPosition(new THREE.Vector3())));
    }
    hips.position.copy(hips.parent.worldToLocal(world));
    hipBendState.delete(hips); // 腰の移動の基準は、この姿勢から取り直す
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    this._followAnchor(e);
    e.legPlan = { key: ownKey(e), pose: this._legPose(vrm), before };
    return false;
  }

  /** @returns {boolean} 届かない手が、まだ「初期姿勢から解き直す」を試していないとき true */
  _solveAll(vrm, enabled, canMove) {
    vrm.scene.updateMatrixWorld(true);
    // 反対の脚への足の目標が 1 つだけのとき、両脚で解いた(解いている)なら、その姿勢を保つ
    const alone = enabled.length === 1 && isOnOtherLeg(...enabled[0])
      ? enabled[0]
      : null;
    if (alone) {
      const [chain, e] = alone;
      if (
        e.legPlan?.key === ownKey(e) && e.legPlan.pose === this._legPose(vrm)
      ) {
        this._followAnchor(e);
        return false;
      }
      if (e.legJob) {
        const pending = this._planLeg(vrm, chain, e);
        if (pending === null) e.blocked = ownKey(e);
        return !!pending;
      }
    }
    // 足が指定されていれば、先にその場所へ足を置く。以降の腰の移動(しゃがみ)も、その足の位置を保つ
    const feet = enabled.filter(([chain, e]) =>
      IK_CHAINS[chain].foot &&
      !(e.blocked && e.anchor && e.blocked === ownKey(e))
    );
    if (feet.length) {
      const entry = this._snapshot(vrm); // 足を寄せる・腰を動かす前の姿勢(両脚で解くときは、ここから始める)
      // 膝・すねで触れる脚は、体についた目標に追従し、接触の点が要る。足を置く(足裏・かかと・つま先)のとは別に扱う
      for (const [chain, e] of feet) {
        if (!limbPart(chain, e.part)) continue;
        this._followAnchor(e);
        this._ensurePoints(vrm, chain, e);
      }
      for (const [, e] of feet) {
        if (e.anchor && this._ownAnchor(vrm, e)) this._followAnchor(e);
      }
      const goals = feet.map(([chain, e]) => this._goal(chain, e));
      const placed = feet.filter(([chain, e]) => !limbPart(chain, e.part));
      // 両足を置くなら、低いほうの足の高さに、モデルを持ち上げる(物の上に立つ)
      if (canMove && placed.length >= 2) this._liftToFeet(vrm, placed);
      // 届かない足は、先に届く位置へ動く(届かないまま解くと、姿勢が定まらずにぷるぷるする)
      // 膝・すねで、他のモデルなど離れたところに触れるときも、置く足と同じく、届く位置まで近づく
      const movers = [
        ...placed,
        ...feet.filter(([chain, e]) =>
          limbPart(chain, e.part) && !this._ownAnchor(vrm, e)
        ),
      ];
      if (canMove) {
        for (const m of movers) {
          if (limbPart(m[0], m[1].part)) this._faceTarget(vrm, m[0], m[1]);
          else {this._faceFoot(
              vrm,
              m[0],
              m[1],
              feet.length === 1 && movers.length === 1,
            );}
        }
        vrm.scene.updateMatrixWorld(true);
      }
      if (canMove && movers.length && this._moveToFoot(vrm, movers)) {
        vrm.scene.updateMatrixWorld(true);
      }
      const before = this._snapshot(vrm);
      const results = solveChains(vrm, goals, this._surfaces(vrm) ?? null);
      vrm.scene.updateMatrixWorld(true);
      if (results) this._retryLegs(vrm, feet, goals, results);
      if (results && canMove) this._meetHands(vrm, feet, enabled);
      if (results && canMove) this._seedLegs(vrm, feet, goals, results);
      // 自分の体に付ける足が、可動域を出た姿勢でしか届かないなら、出たまま止めずに、解く前の姿勢へ戻す(同じ目標では、もう解かない)
      // 初期値を変えて解き直しても(_seedLegs / _meetHands)届かないままの足も、無理な姿勢で止めずに戻す
      const bad = placed.filter(([chain, e]) => {
        // 何もない遠くの床などへ、まったく届かないときは、脚を伸ばしてしゃがんだまま止めず、解く前の姿勢にする
        if (!e.anchor || !this._ownAnchor(vrm, e)) {
          return enabled.every(([c]) => IK_CHAINS[c].foot) &&
            getEndPoint(vrm, chain, e.part).position.distanceTo(e.target) >
              FAR_UNREACHED * bodyScale(vrm);
        }
        if (legViolation(vrm, IK_CHAINS[chain].side) > LIMIT_TOLERANCE) {
          return true;
        }
        const key = ownKey(e);
        const tried = e.seedKey === key || e.meetKey === key;
        // 手などの目標もあるときは、足だけを外すと、腰の動きで脚が引きずられるので、可動域を出たときだけ戻す
        if (!tried || !enabled.every(([c]) => IK_CHAINS[c].foot)) return false;
        const end = getEndPoint(vrm, chain, e.part);
        return end.position.distanceTo(e.target) >
          UNREACHED_REVERT * bodyScale(vrm);
      });
      // 膝・すねも、何もない遠くへ届かないときは、同じく姿勢を戻す
      if (enabled.every(([c]) => IK_CHAINS[c].foot)) {
        for (const [chain, e] of feet) {
          if (
            !limbPart(chain, e.part) || (e.anchor && this._ownAnchor(vrm, e))
          ) continue;
          if (
            getEndPoint(vrm, chain, e.part).position.distanceTo(e.target) >
              FAR_UNREACHED * bodyScale(vrm)
          ) {
            bad.push([chain, e]);
          }
        }
      }
      // 自分の体に触れる足は、触れる相手の中へ入った点(つま先・足首・すねなど)を、外へ押し出す。触れる点は、目標に付けたまま。
      // 押し出せず、目標にも届かないまま深く入っていれば、その姿勢で止めず、解く前の姿勢へ戻す
      if (!bad.length) {
        for (const chain of this._release(vrm, feet)) {
          const f = feet.find(([c]) => c === chain);
          if (f && enabled.every(([c]) => IK_CHAINS[c].foot)) bad.push(f);
        }
      }
      if (bad.length) {
        this._restoreSnapshot(vrm, before);
        // 反対の脚に付ける足は、あきらめる前に、両脚をまとめて解く(ドラッグ中は、離してから)
        if (alone && bad.some(([c]) => c === alone[0])) {
          if (alone[1] === this._following) {
            this._restoreSnapshot(vrm, entry);
            return true;
          }
          this._restoreSnapshot(vrm, entry);
          if (this._planLeg(vrm, ...alone)) return true;
        }
        for (const [, e] of bad) if (e.anchor) e.blocked = ownKey(e);
        vrm.scene.updateMatrixWorld(true);
      } else if (
        alone &&
        getEndPoint(vrm, alone[0], alone[1].part).position.distanceTo(
            alone[1].target,
          ) >
          (LEG_MISSED + (limbPart(alone[0], alone[1].part) ? LEG_LIMB : 0)) *
            bodyScale(vrm)
      ) {
        if (alone[1] === this._following) return true;
        const solved = this._snapshot(vrm);
        // 解けなくても、近くまで届いていれば、その姿勢を残す。遠いままなら、残さない
        const near = getEndPoint(vrm, alone[0], alone[1].part).position
          .distanceTo(alone[1].target) <=
          (LEG_NEAR + (limbPart(alone[0], alone[1].part) ? LEG_LIMB : 0)) *
            bodyScale(vrm);
        this._restoreSnapshot(vrm, entry);
        vrm.scene.updateMatrixWorld(true);
        const pending = this._planLeg(
          vrm,
          ...alone,
          near ? { solved, before: entry } : undefined,
        );
        if (pending) return true;
        if (pending === null) {
          if (near) this._restoreSnapshot(vrm, solved);
          else alone[1].blocked = ownKey(alone[1]);
        }
        vrm.scene.updateMatrixWorld(true);
      }
    }
    // 膝・すねで触れるとき、足は自由なので、足首を伸ばす(つま先を下げる)。床を突き抜けない所までで、可動域を超えない
    for (const [chain, e] of feet) {
      if (limbPart(chain, e.part) && !e.blocked) this._extendAnkle(vrm, chain);
    }
    const active = enabled.filter(([chain]) => !IK_CHAINS[chain].foot);
    if (!active.length) return false;
    // 自分のすね・足に触れるときは、歩く・寝る・向き直るをせず、その場で足を残して解く(動いても目標に近づかない)
    if (
      !feet.length &&
      (active.some(([, e]) => isPlanted(e)) ||
        (active.length > 1 && active.some(([, e]) => isKneeOnThigh(vrm, e))))
    ) {
      const pending = this._reachOwnLeg(vrm, active, canMove);
      for (const [chain, e] of active) this._applyGrip(vrm, chain, e);
      return pending;
    }
    if (canMove && !feet.length) this._leaveObstacle(vrm, active);
    const bodySurface = this._surfaces(vrm) ?? null;
    for (const [, e] of active) this._followAnchor(e);
    // 体の点の目標が変わったら、座った・かがんだ腰と脚を、立ち姿に戻してから解く(座ったままでは、高い目標へ腰が上がらない)
    if (canMove && !feet.length && !this._lying(vrm)) {
      for (const [chain, e] of active) {
        if (!IK_CHAINS[chain].body) continue;
        const key = this._targetKey(e);
        if (e.restKey === key) continue;
        const first = e.restKey === undefined;
        e.restKey = key;
        if (!first) this._resetLower(vrm);
      }
    }
    if (canMove && !feet.length) this._moveOverBody(vrm, active);
    for (const [, e] of active) e.plan = null; // 別の場所を経て戻ってきたときは、あらためて解き直す
    const goals = active.map(([chain, e]) => {
      this._ensurePoints(vrm, chain, e);
      return this._goal(chain, e);
    });
    let results = solveChains(vrm, goals, bodySurface);
    if (!results) return false;
    // 両手(両肘など)が、肩から腕を伸ばしても届かないほど低く、今の姿勢でも届いていなければ、歩いて近づく前に、体を横たえてみる
    // (片手だけなら、しゃがむ・かがむ・歩くで届くので、それらで届かなかったときの最後の手段にする)
    if (
      canMove && !feet.length && !this._lying(vrm) &&
      this._isUnreached(active, results) && this._lowCount(vrm, active) >= 2
    ) {
      results = this._lieDown(vrm, active, goals, results) ?? results;
    }
    // 体の点は、目標の面に付けられる向きに、体を向ける(背中を床なら仰向け、など)
    if (canMove && !feet.length) {
      results = this._alignBody(vrm, active, goals, results);
    }
    // 体を横たえているとき、今の姿勢で届かなくなれば、立ち姿に戻して解き直す(そのあと、必要ならまた横たえる)
    const lie = vrm.scene.userData;
    if (this._lying(vrm)) {
      // 横たえた直後は、まだ収束の途中なので、しばらく届かなくても待つ
      lie.ikLieBad = this._isUnreached(active, results)
        ? (lie.ikLieBad || 0) + 1
        : 0;
    }
    if (
      this._lying(vrm) && !lie.ikLieBody && canMove && !feet.length &&
      lie.ikLieBad > LIE_PATIENCE
    ) {
      this._standUp(vrm, active);
      for (const [, e] of active) this._followAnchor(e);
      results = solveChains(vrm, goals, this._surfaces(vrm) ?? null) ?? results;
    }
    // 届かない目標があれば、確実に届く立ち位置へ移動してから(1 回で)解き直す。それでも届かなければ、さらに近づく
    for (
      let attempt = 0;
      canMove && !feet.length && !this._lying(vrm) &&
      attempt < STAND_RATIOS.length;
      // 足を指定したら、その場から動かない
      attempt++
    ) {
      if (!this._moveToStance(vrm, active, results, STAND_RATIOS[attempt])) {
        break;
      }
      vrm.scene.updateMatrixWorld(true);
      for (const [, e] of active) this._followAnchor(e);
      results = solveChains(vrm, goals, bodySurface) ?? results;
    }
    // 立ったままでは(しゃがむ・かがむ・歩くでも)届かない状態が続くなら、最後の手段として体を横たえて届かせる
    if (canMove && !feet.length && !this._lying(vrm)) {
      const u = vrm.scene.userData;
      u.ikUnreached = this._isUnreached(active, results)
        ? (u.ikUnreached || 0) + 1
        : 0;
      if (u.ikUnreached >= LIE_AFTER) {
        results = this._lieDown(vrm, active, goals, results) ?? results;
      }
    }
    // 届いていても、体を突き抜けているなら、突き抜けない立ち位置を探す
    if (
      canMove && !feet.length && !this._lying(vrm) &&
      this._moveToClear(vrm, active, goals, bodySurface, results, enabled)
    ) {
      vrm.scene.updateMatrixWorld(true);
      results = solveChains(vrm, goals, bodySurface) ?? results;
    }
    active.forEach(([chain, e], i) => {
      // 局所解にはまって、ずっと届かないときは、腕を初期姿勢に戻して解き直してみる(間隔をあけて、良くなったときだけ採用)
      const bad = results[i].posErr > RETRY_ERROR ||
        results[i].depth > STUCK_DEPTH;
      e.stuck = bad ? (e.stuck ?? 0) + 1 : 0;
      e.cooldown = Math.max(0, (e.cooldown ?? 0) - 1);
      const tkey = this._targetKey(e);
      if (e.stuck >= STUCK_FRAMES && e.cooldown === 0 && e.retryKey !== tkey) {
        e.cooldown = RETRY_INTERVAL;
        e.retryKey = tkey; // 同じ目標では、1 回だけ(1 回が重く、やっても変わらないことが多いので)
        this._retryFromRest(
          vrm,
          chain,
          i,
          goals,
          bodySurface,
          e,
          results[i].posErr + 2 * results[i].depth,
        );
      }
    });
    // 握り: 手の姿勢が決まったあとで、指を曲げる
    for (const [chain, e] of active) this._applyGrip(vrm, chain, e);
    return active.some(([, e], i) =>
      (results[i].posErr > RETRY_ERROR || results[i].depth > STUCK_DEPTH) &&
      e.retryKey !== this._targetKey(e)
    );
  }

  /**
   * 自分のすね・足に触れる目標を解く。今の姿勢から解いて届かなければ、前屈・しゃがみ方の違う姿勢をいくつか初期値にして、
   * いちばん良い解を採る。画面が止まらないように、初期値は 1 回の呼び出しで 1 つずつ試し、その時点でいちばん良い姿勢を見せる。
   * 解き終えたら、目標や姿勢が変わるまで解き直さない(毎フレーム解くと、わずかに揺れ続ける)
   * @returns {boolean} まだ試す初期値が残っていて、次のフレームも呼んでほしいとき true
   */
  _reachOwnLeg(vrm, active, canMove) {
    if (canMove && this._lying(vrm)) this._standUp(vrm, active);
    vrm.scene.updateMatrixWorld(true);
    for (const [, e] of active) this._followAnchor(e);
    const keyOf = (e) => `${e.part}|${e.manualRoll ? e.roll : ""}`;
    // 解いたあとに、手で関節を動かされていないか調べるための、解く関節と脚の向き
    const posed = () =>
      [
        ...active.flatMap(([chain, e]) =>
          specFor(vrm, chain, e.part).joints.map((j) => j.bone)
        ),
        ...["left", "right"].flatMap((
          s,
        ) => [`${s}UpperLeg`, `${s}LowerLeg`, `${s}Foot`]),
      ].flatMap((b) =>
        vrm.humanoid.getNormalizedBoneNode(b)?.quaternion.toArray() ?? []
      )
        .map((v) => v.toFixed(3)).join();
    const following = active.some(([, e]) => e === this._following);
    const before = posed();
    const jobs = this._planJobs ??= new WeakMap();
    if (
      !following &&
      active.every(([, e]) =>
        e.plan && e.plan.key === keyOf(e) && e.plan.pose === before &&
        e.plan.at.distanceTo(e.target) < PLAN_MOVE
      )
    ) {
      jobs.delete(vrm);
      return false;
    }
    const hips = vrm.humanoid.getNormalizedBoneNode("hips");
    const hasHip = !!captureHipBend(vrm);
    for (const [chain, e] of active) this._ensurePoints(vrm, chain, e);
    const surfaces = this._surfaces(vrm) ?? null;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    const nodes = Object.keys(vrm.humanoid.humanBones)
      .map((name) => vrm.humanoid.getNormalizedBoneNode(name))
      .filter(Boolean);
    const save = () => ({
      q: nodes.map((n) => n.quaternion.clone()),
      hip: hipOffset(vrm),
    });
    const load = (pose) => {
      nodes.forEach((n, i) => n.quaternion.copy(pose.q[i]));
      settleHipBend(vrm, pose.hip);
      vrm.scene.updateMatrixWorld(true);
    };
    // 解の悪さ(m): 目標との距離、体への入り込み、足の傾き、床の下に入った深さ
    const solve = (loose = false, locked = false) => {
      const gs = active.map(([chain, e]) => {
        const g = {
          ...this._goal(chain, e),
          planted: isPlanted(e) || isKneeOnThigh(vrm, e),
        };
        const x = locked ? { ...g, lockHips: true } : g;
        return loose ? { ...x, target: { position: g.target.position } } : x;
      });
      const results = solveChains(vrm, gs, surfaces);
      if (!results) return Infinity;
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      // 触れる脚は、腰の動きで一緒に動く。解いた目標は古いので、動いた目標に対する、手の本当の誤差で比べる
      for (const [, e] of active) this._followAnchor(e);
      const miss = active.map(([chain, e], i) => {
        if (!e.handPoints || e.part === "fingers") return results[i].posErr;
        const node = handPointsNode(vrm, chain, e.part);
        let d = Infinity;
        for (let k = 0; k < e.handPoints.length; k += 3) {
          _hv1.set(e.handPoints[k], e.handPoints[k + 1], e.handPoints[k + 2])
            .applyMatrix4(node.matrixWorld);
          d = Math.min(d, _hv1.distanceTo(e.target));
        }
        return d;
      });
      const low = this._callbacks.getLowestY?.(vrm) ?? null;
      const under = low === null ? 0 : Math.max(0, floorOf(vrm) - low - 0.005);
      const twist = hasHip
        ? hipBendState.get(hips).legs.reduce((m, l) => Math.max(m, l.over), 0)
        : 0;
      return results.reduce(
        (m, r, i) => Math.max(m, miss[i] + 2 * r.depth),
        0,
      ) +
        under + twist;
    };
    // ドラッグ中は、今の姿勢から解くだけにする(初期姿勢の総当たりは、離してから)
    if (following) {
      solve();
      jobs.delete(vrm);
      return true;
    }
    const key = active.map(([chain, e]) => `${chain}|${keyOf(e)}`).join();
    let job = jobs.get(vrm);
    if (
      !job || job.key !== key || job.pose !== before ||
      active.some(([, e], i) => job.at[i].distanceTo(e.target) >= PLAN_MOVE)
    ) {
      const score = solve();
      job = {
        key,
        at: active.map(([, e]) => e.target.clone()),
        next: 0,
        score,
        best: save(),
      };
      jobs.set(vrm, job);
    } else if (job.next < 2 * PLAN_SEEDS.length) {
      // 前半は腰も動かして解き、後半は、各初期値の腰のまま固定して解く(触れる脚の目標が動かないので、確実に詰められる)
      const locked = job.next >= PLAN_SEEDS.length;
      const [bend, drop, back, out] =
        PLAN_SEEDS[job.next++ % PLAN_SEEDS.length];
      // 初期値: 体幹を戻し、腰を前屈・しゃがみの形にして(脚は、足を残したまま腰から決まる)、腕を目標へ向ける
      for (const [chain, e] of active) {
        for (const j of specFor(vrm, chain, e.part).joints) {
          if (!j.hipBend && !j.hipMove) {
            vrm.humanoid.getNormalizedBoneNode(j.bone)?.quaternion.identity();
          }
        }
      }
      const st = hipBendState.get(hips);
      hips.quaternion.setFromEuler(_eul.set(bend * flip, 0, 0));
      const t = st.fwd.clone().multiplyScalar(-back * st.len);
      t.y = -drop * st.len;
      settleHipBend(vrm, t);
      vrm.scene.updateMatrixWorld(true);
      for (const [chain, e] of active) {
        const spec = specFor(vrm, chain, e.part);
        const aim = e.target.clone();
        if (out && spec.side) {
          // 左脚へ向く向き(親の座標)を世界の向きにして、腕の側へずらす(腕を、膝の外側へ通す)
          aim.addScaledVector(
            st.side.clone().transformDirection(hips.parent.matrixWorld),
            spec.side === "left" ? out : -out,
          );
        }
        this._aimArm(vrm, spec, aim);
      }
      const score = solve(false, locked);
      if (score < job.score) Object.assign(job, { score, best: save() });
    }
    load(job.best);
    if (hasHip && job.score > PLAN_DONE && job.next < 2 * PLAN_SEEDS.length) {
      job.pose = posed();
      return true;
    }
    // まだ少し届かないときは、手のひらの向きを問わずに、位置だけを詰める
    if (job.score > PLAN_DONE) {
      const score = solve(true);
      if (score >= job.score) load(job.best);
    }
    jobs.delete(vrm);
    for (const [, e] of active) {
      this._followAnchor(e);
      e.plan = { key: keyOf(e), at: e.target.clone(), pose: posed() };
    }
    return false;
  }

  /** 腕を、肩から目標へ向けて伸ばす(解の初期値)。腕の鎖でなければ、何もしない */
  _aimArm(vrm, spec, target) {
    if (!spec.side) return;
    const [upper, lower] = ["UpperArm", "LowerArm"].map((n) =>
      vrm.humanoid.getNormalizedBoneNode(`${spec.side}${n}`)
    );
    if (!upper || !lower) return;
    const from = upper.getWorldPosition(new THREE.Vector3());
    const cur = lower.getWorldPosition(new THREE.Vector3()).sub(from)
      .normalize();
    const want = target.clone().sub(from).normalize();
    const turn = new THREE.Quaternion().setFromUnitVectors(cur, want);
    const parent = upper.parent.getWorldQuaternion(new THREE.Quaternion());
    const world = upper.getWorldQuaternion(new THREE.Quaternion());
    upper.quaternion.copy(parent.invert().multiply(turn).multiply(world));
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 足の裏を、自分の手(腕)に付けるとき、手が自分の目標を持っていなければ、手も足へ迎えに行く。
   * 足だけで届かせようとすると、腕を下ろしたままの手には届かない。足と手の中間に両方を寄せ、体幹(腰・背骨)も使って、
   * 近づいた分で距離を詰め直すのを繰り返す(中間は毎回取り直す)。同じ目標では 1 回だけ
   */
  _meetHands(vrm, feet, enabled) {
    const body = this._surfaces(vrm) ?? null;
    for (const [chain, e] of feet) {
      if (limbPart(chain, e.part) || !e.anchor?.own || !e.normal) continue;
      const m = ARM_ANCHOR.exec(e.anchor.name);
      if (!m) continue;
      const handChain = `${m[1]}Hand`;
      if (enabled.some(([c]) => c === handChain)) continue; // 手に自分の目標があれば、その位置から動かさない
      const key = `${e.anchor.name}:${
        e.anchor.p0.toArray().map((v) => v.toFixed(3))
      }`;
      if (e.meetKey === key) continue;
      e.meetKey = key;
      const footEnd = () => getEndPoint(vrm, chain, e.part).position;
      const hm = vrm.humanoid;
      const all = Object.keys(hm.humanBones).map((n) =>
        hm.getNormalizedBoneNode(n)
      ).filter(Boolean);
      const hips = hm.getNormalizedBoneNode("hips");
      const saved = all.map((n) => [n.quaternion.clone(), n.position.clone()]);
      const restore = (poses) => {
        all.forEach((n, i) => {
          n.quaternion.copy(poses[i][0]);
          n.position.copy(poses[i][1]);
        });
        vrm.scene.updateMatrixWorld(true);
      };
      this._followAnchor(e);
      const hand0 = e.target.clone();
      // 手は動かせるので、クリックした面の向きにはこだわらない。足裏は下向き(自然な向き)にして、手の触れる面(手のひらか甲)を上へ向ける
      const palmSide =
        getEndPoint(vrm, handChain, "center").palmNormal.dot(e.normal) >= 0
          ? 1
          : -1;
      const soleDown = new THREE.Vector3(0, -1, 0);
      // 足が楽に・自由に動ける場所(体の前、自分の側、低め)を何か所か試し、足の向きまで合い、手が動く距離も短い所を、会う場所に選ぶ。
      // 足は、立ち姿から動かせる範囲が決まっているので、手や体幹のほうを、そこへ迎えに行かせる
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(
        vrm.scene.quaternion,
      ).setY(0).normalize();
      const lat = new THREE.Vector3().crossVectors(
        new THREE.Vector3(0, 1, 0),
        fwd,
      ).normalize();
      const side = IK_CHAINS[chain].side === "left" ? 1 : -1;
      const base = hips.getWorldPosition(new THREE.Vector3());
      const floor = vrm.scene.position.y;
      let best = null;
      for (const h of MEET_HEIGHTS) {
        for (const f of MEET_FORWARD) {
          for (const s of MEET_SIDE) {
            const m = new THREE.Vector3(base.x, floor + h, base.z)
              .addScaledVector(fwd, f).addScaledVector(lat, side * s);
            restore(saved);
            const footGoal = this._goal(chain, e);
            footGoal.target = {
              ...footGoal.target,
              position: m,
              palmNormal: soleDown,
            };
            let r = null;
            for (let pass = 0; pass < 2; pass++) {
              r = solveChains(vrm, [footGoal], body, { presolve: false }) ?? r;
            }
            if (!r) continue;
            vrm.scene.updateMatrixWorld(true);
            const score = r[0].cost + MEET_HAND_WEIGHT * m.distanceTo(hand0);
            if (!best || score < best.score) {
              best = {
                score,
                m,
                poses: all.map((
                  n,
                ) => [n.quaternion.clone(), n.position.clone()]),
              };
            }
          }
        }
      }
      if (!best) {
        restore(saved);
        continue;
      }
      restore(best.poses);
      const run = (surf) => {
        for (let pass = 0; pass < MEET_PASSES; pass++) {
          const footGoal = this._goal(chain, e);
          footGoal.target = {
            ...footGoal.target,
            position: best.m,
            palmNormal: soleDown,
          };
          const handGoal = {
            chain: handChain,
            part: "center",
            handPoints: null,
            lockTrunk: false,
            // 触れる点(手のひらのどこか)を m に合わせるため、手の先端の目標は、触れる点との今のずれだけずらす
            target: {
              position: best.m.clone().sub(e.target).add(
                getEndPoint(vrm, handChain, "center").position,
              ),
              palmNormal: pass < MEET_PASSES / 2
                ? null
                : new THREE.Vector3(0, palmSide, 0), // 先に位置を合わせ、あとから向きも合わせる
              fingerDir: null,
            },
          };
          if (!solveChains(vrm, [footGoal, handGoal], surf)) break;
          vrm.scene.updateMatrixWorld(true);
          this._followAnchor(e);
          if (footEnd().distanceTo(e.target) < 0.01) break;
        }
        return footEnd().distanceTo(e.target);
      };
      // 脚や体を避けながら解く。触れる相手(足)が体の一部なので、避けると近づけない。届かなかったときだけ、避けずに解き直す
      const d1 = run(body);
      if (d1 > 0.02) {
        restore(best.poses);
        run(null);
      }
    }
  }

  /**
   * 自分の体(反対の脚・手)に足の裏を付けるとき、脚は立ち姿から曲げ始めると、股関節の開きや外向きのひねりを使わない
   * 局所解(膝を深く曲げて足が届かない姿勢)にはまる。そこで、脚を開いて外向きにひねり、膝を曲げた姿勢(あぐら・木のポーズ
   * のような、足の自由度が大きい向き)をいくつか初期値にして解き、今より明らかに良いときだけ採る(同じ目標では 1 回だけ)
   */
  _seedLegs(vrm, feet, goals, results) {
    const todo = [];
    const reachedInside = new Set();
    feet.forEach(([chain, e], i) => {
      if (limbPart(chain, e.part) || !e.anchor || !this._ownAnchor(vrm, e)) {
        return;
      }
      if (e.meetKey) return; // 手が迎えに行った目標は、そのままにする(_meetHands)
      const key = ownKey(e);
      if (e.seedKey === key) return;
      const r = results[i];
      const rot = (r.cost - r.posErr - r.depth) / ROT_WEIGHT;
      const reached = r.posErr <= RETRY_ERROR && rot <= LIMB_ROT_RETRY;
      // 届いていても、足が触れる相手に入っていれば、別の姿勢を探す(入らない姿勢が見つかったときだけ採る)
      const inside = reached &&
        maxPenetration(vrm, {
            ...goals[i],
            release: true,
            releasePoints: SCREEN_POINTS,
          }, this._surfaces(vrm) ?? null) > RELEASE_DEPTH;
      if (reached && !inside) return;
      if (reached) reachedInside.add(chain);
      e.seedKey = key;
      todo.push(chain);
    });
    if (!todo.length) return;
    const hm = vrm.humanoid;
    const hips = hm.getNormalizedBoneNode("hips");
    const all = Object.keys(hm.humanBones)
      .map((name) => hm.getNormalizedBoneNode(name))
      .filter(Boolean);
    const surfaces = this._surfaces(vrm) ?? null;
    const sum = (rs) => rs.reduce((a, r) => a + r.cost, 0);
    // 比べる相手は、今の姿勢をもう少し解いて収束させたもの(途中の姿勢と比べると、初期値の違いを見誤る)
    for (let pass = 0; pass < 6; pass++) {
      results = solveChains(vrm, goals, surfaces) ?? results;
    }
    vrm.scene.updateMatrixWorld(true);
    const saved = all.map((n) => [n.quaternion.clone(), n.position.clone()]);
    const oldState = hipBendState.get(hips);
    const supports = ["leftFoot", "rightFoot"]
      .filter((n) => !feet.some(([chain]) => chain === n))
      .map((n) => hm.getNormalizedBoneNode(n))
      .filter(Boolean);
    const supportAt = supports.map((n) =>
      n.getWorldPosition(new THREE.Vector3())
    );
    const restore = (poses, state) => {
      all.forEach((n, i) => {
        n.quaternion.copy(poses[i][0]);
        n.position.copy(poses[i][1]);
      });
      if (state) hipBendState.set(hips, state);
      vrm.scene.updateMatrixWorld(true);
    };
    let best = {
      cost: sum(results),
      poses: saved,
      state: oldState,
      free: false,
    };
    const baseCost = best.cost;
    // [股関節の曲げ, 開き, 外向きのひねり, 膝] (度。開き・ひねりは、外向きを正とする)
    const SEEDS = [
      [-70, 40, 35, 110],
      [-90, 20, 0, 130],
      [-50, 60, 40, 90],
      [-100, 45, 45, 140],
      [-80, 0, 0, 90], // 椅子に座ったような、足を前に出して膝を直角に曲げた姿勢
      [-60, 15, 0, 70],
      [-30, 10, 0, 30],
      [10, 80, 60, 150], // 脚を横へ開いて外向きにひねり、膝を深く曲げた姿勢(あぐら・木のポーズ。太ももに足の裏が付く)
      [-30, 80, 60, 150],
    ];
    const D = Math.PI / 180;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1; // VRM0 は x/z の符号が、可動域(VRM1 の向き)と逆
    // 可動域の中から、足の裏が目標の位置と向きにいちばん近い姿勢を、乱数でいくつも試して探し、初期値に加える
    // (手で決めた姿勢では届かない、可動域の端に近い姿勢も見つけられる)
    const sampled = [];
    for (const chain of todo) {
      const side = IK_CHAINS[chain].side;
      const upper = hm.getNormalizedBoneNode(`${side}UpperLeg`);
      const lower = hm.getNormalizedBoneNode(`${side}LowerLeg`);
      const foot = hm.getNormalizedBoneNode(`${side}Foot`);
      const lu = getBoneLimit(`${side}UpperLeg`);
      const ll = getBoneLimit(`${side}LowerLeg`);
      const lf = getBoneLimit(`${side}Foot`);
      const gi = feet.findIndex(([c]) => c === chain);
      if (!upper || !lower || !foot || !lu || !ll || !lf || gi < 0) continue;
      const tg = goals[gi].target;
      // 再現できる乱数(同じ目標なら、同じ姿勢になる。テストの結果も、実行のたびに変わらない)
      const next = random(17 + gi);
      const rnd = (r) => r[0] + next() * (r[1] - r[0]);
      const eu = new THREE.Euler();
      const top = [];
      restore(saved, oldState);
      for (let it = 0; it < SEED_SAMPLES; it++) {
        const u = [rnd(lu.x), rnd(lu.y), rnd(lu.z)];
        const k = rnd(ll.x);
        const f = [rnd(lf.x), rnd(lf.z)];
        upper.quaternion.setFromEuler(
          eu.set(u[0] * flip, u[1], u[2] * flip, lu.order),
        );
        lower.quaternion.setFromEuler(eu.set(k * flip, 0, 0, ll.order));
        foot.quaternion.setFromEuler(
          eu.set(f[0] * flip, 0, f[1] * flip, lf.order),
        );
        upper.updateMatrixWorld(true);
        const ep = getEndPoint(vrm, chain, feet[gi][1].part);
        const score = ep.position.distanceTo(tg.position) +
          (tg.palmNormal
            ? SEED_NORMAL_WEIGHT * (1 - ep.palmNormal.dot(tg.palmNormal))
            : 0);
        top.push({ score, chain, u, k, f });
      }
      top.sort((x, y) => x.score - y.score);
      sampled.push(...top.slice(0, SEED_TOP));
      restore(saved, oldState);
    }
    // 足のメッシュの点が、触れる相手の中へ入っていない姿勢か(入る姿勢は、後から直すより、初めから使わない)
    const clear = (chain) => {
      const gi = feet.findIndex(([c]) => c === chain);
      return maxPenetration(vrm, {
        ...goals[gi],
        release: true,
        releasePoints: SCREEN_POINTS,
      }, surfaces) <= RELEASE_DEPTH;
    };
    // 式で求めた姿勢(股関節で向きを決め、膝で距離を合わせる)。可動域に収まるものがあれば、位置も向きも合った姿勢になる
    const analytic = [];
    for (const chain of todo) {
      const gi = feet.findIndex(([c]) => c === chain);
      if (gi < 0) continue;
      const tg = goals[gi].target;
      restore(saved, oldState);
      const list = analyticLeg(
        vrm,
        chain,
        feet[gi][1].part,
        tg.position,
        tg.palmNormal ?? soleDownVec,
      );
      const side = IK_CHAINS[chain].side;
      const nodes = ["UpperLeg", "LowerLeg", "Foot"].map((n) =>
        hm.getNormalizedBoneNode(`${side}${n}`)
      );
      // 入らない姿勢を先に使う(良い順)。入る姿勢しかなければ、浅いものから使う(そのあとの押し出しで直せることがある)
      const ok = [], rest = [];
      for (const c of list) {
        if (c.violation >= 0.01) continue; // 可動域を出る姿勢は使わない
        nodes[0].quaternion.copy(c.qu);
        nodes[1].quaternion.copy(c.ql);
        nodes[2].quaternion.copy(c.qf);
        vrm.scene.updateMatrixWorld(true);
        const depth = maxPenetration(vrm, {
          ...goals[gi],
          release: true,
          releasePoints: SCREEN_POINTS,
        }, surfaces);
        if (depth <= RELEASE_DEPTH) ok.push(c);
        else rest.push({ c, depth });
      }
      rest.sort((x, y) => x.depth - y.depth);
      if (!reachedInside.has(chain)) ok.push(...rest.map((r) => r.c)); // 届いているのに入っている足は、入らない姿勢があるときだけ変える
      ok.length = Math.min(ok.length, SEED_ANALYTIC);
      analytic.push(...ok.map((c) => ({ chain, ...c })));
    }
    restore(saved, oldState);
    // 式で求めた姿勢が、すべての足で見つかったら、それを採る(位置は合う。向きは、斜めに当てる向きを目標にし直す)
    if (todo.every((chain) => analytic.some((a) => a.chain === chain))) {
      for (const chain of todo) {
        const a = analytic.find((x) => x.chain === chain);
        const side = IK_CHAINS[chain].side;
        hm.getNormalizedBoneNode(`${side}UpperLeg`).quaternion.copy(a.qu);
        hm.getNormalizedBoneNode(`${side}LowerLeg`).quaternion.copy(a.ql);
        hm.getNormalizedBoneNode(`${side}Foot`).quaternion.copy(a.qf);
        const e = feet.find(([c]) => c === chain)[1];
        e.relaxed = {
          key: ownKey(e),
          palmNormal: a.palmNormal,
          fingerDir: a.fingerDir,
        };
      }
      vrm.scene.updateMatrixWorld(true);
      for (const [, e] of feet) {
        if (e.anchor && this._ownAnchor(vrm, e)) this._followAnchor(e);
      }
      return;
    }
    const seeds = [
      ...analytic.map((a) => ({ analytic: a })),
      ...sampled.map((t) => ({ sampled: t })),
      ...SEEDS.map((fixed) => ({ fixed })),
    ];
    for (const seed of seeds) {
      restore(saved, oldState);
      for (const chain of todo) {
        const side = IK_CHAINS[chain].side;
        const upper = hm.getNormalizedBoneNode(`${side}UpperLeg`);
        const lower = hm.getNormalizedBoneNode(`${side}LowerLeg`);
        const foot = hm.getNormalizedBoneNode(`${side}Foot`);
        const lu = getBoneLimit(`${side}UpperLeg`);
        const ll = getBoneLimit(`${side}LowerLeg`);
        const lf = getBoneLimit(`${side}Foot`);
        if (!upper || !lower || !foot || !lu || !ll || !lf) continue;
        if (seed.analytic) {
          const a = seed.analytic;
          if (a.chain !== chain) continue;
          upper.quaternion.copy(a.qu);
          lower.quaternion.copy(a.ql);
          foot.quaternion.copy(a.qf);
        } else if (seed.sampled) {
          const t = seed.sampled;
          if (t.chain !== chain) continue;
          upper.quaternion.setFromEuler(
            new THREE.Euler(t.u[0] * flip, t.u[1], t.u[2] * flip, lu.order),
          );
          lower.quaternion.setFromEuler(
            new THREE.Euler(t.k * flip, 0, 0, ll.order),
          );
          foot.quaternion.setFromEuler(
            new THREE.Euler(t.f[0] * flip, 0, t.f[1] * flip, lf.order),
          );
        } else {
          const sgn = side === "left" ? 1 : -1;
          const f = seed.fixed;
          upper.quaternion.setFromEuler(
            new THREE.Euler(
              f[0] * D * flip,
              sgn * f[2] * D,
              sgn * f[1] * D * flip,
              lu.order,
            ),
          );
          lower.quaternion.setFromEuler(
            new THREE.Euler(f[3] * D * flip, 0, 0, ll.order),
          );
          clampToLimit(upper, `${side}UpperLeg`, flip);
          clampToLimit(lower, `${side}LowerLeg`, flip);
        }
      }
      vrm.scene.updateMatrixWorld(true);
      for (const [, e] of feet) {
        if (e.anchor && this._ownAnchor(vrm, e)) this._followAnchor(e);
      }
      let next = null;
      for (let pass = 0; pass < 6; pass++) {
        next = solveChains(vrm, goals, surfaces);
      }
      if (!next) continue;
      const moved = supports.some((n, i) =>
        n.getWorldPosition(_hv1).distanceTo(supportAt[i]) > RETRY_SUPPORT_MOVE
      );
      const cost = sum(next);
      const free = todo.every(clear);
      if (
        !moved &&
        (free && !best.free
          ? cost < baseCost * 0.8
          : cost < best.cost * 0.8 && free === best.free)
      ) {
        best = {
          free,
          cost,
          poses: all.map((n) => [n.quaternion.clone(), n.position.clone()]),
          state: hipBendState.get(hips),
        };
      }
    }
    restore(best.poses, best.state);
    for (const [, e] of feet) {
      if (e.anchor && this._ownAnchor(vrm, e)) this._followAnchor(e);
    }
  }

  /**
   * 膝・すねで触れる脚が、深くしゃがんだ姿勢などの局所解にはまって、位置や向きが合わないままのとき、
   * 脚と腰を初期姿勢に戻して解き直す(同じ目標では 1 回だけ。明らかに良くなったときだけ採用)
   */
  _retryLegs(vrm, feet, goals, results) {
    const bad = feet.some(([chain, e], i) => {
      if (!limbPart(chain, e.part) || e.retryKey === this._targetKey(e)) {
        return false;
      }
      const r = results[i];
      const rot = (r.cost - r.posErr - r.depth) / ROT_WEIGHT;
      return r.posErr > RETRY_ERROR || rot > LIMB_ROT_RETRY;
    });
    if (!bad) return;
    for (const [chain, e] of feet) {
      if (limbPart(chain, e.part)) e.retryKey = this._targetKey(e);
    }
    const hm = vrm.humanoid;
    const hips = hm.getNormalizedBoneNode("hips");
    const all = Object.keys(hm.humanBones)
      .map((name) => hm.getNormalizedBoneNode(name))
      .filter(Boolean);
    const saved = all.map((n) => [n.quaternion.clone(), n.position.clone()]);
    const oldState = hipBendState.get(hips);
    // 戻すのは、腰と脚(の関節)だけ。腕などは、今の姿勢のまま
    const reset = new Set([
      hips,
      ...feet.flatMap(([chain]) =>
        IK_CHAINS[chain].joints.map((j) => hm.getNormalizedBoneNode(j.bone))
      ),
    ]);
    const surfaces = this._surfaces(vrm) ?? null;
    const sum = (rs) => rs.reduce((a, r) => a + (r.boostedCost ?? r.cost), 0);
    const before = sum(results);
    // 目標を持たない足(支えの足)は、動かさない
    const supports = ["leftFoot", "rightFoot"]
      .filter((n) => !feet.some(([chain]) => chain === n))
      .map((n) => hm.getNormalizedBoneNode(n))
      .filter(Boolean);
    const supportAt = supports.map((n) =>
      n.getWorldPosition(new THREE.Vector3())
    );
    hm.resetNormalizedPose();
    all.forEach((n, i) => {
      if (reset.has(n)) return;
      n.quaternion.copy(saved[i][0]);
      n.position.copy(saved[i][1]);
    });
    vrm.scene.updateMatrixWorld(true);
    let next = null;
    for (let pass = 0; pass < 4; pass++) {
      next = solveChains(vrm, goals, surfaces);
    }
    const supportMoved = () =>
      supports.some((n, i) =>
        n.getWorldPosition(_hv1).distanceTo(supportAt[i]) > RETRY_SUPPORT_MOVE
      );
    const moved = supportMoved();
    if (!next || moved || sum(next) > before * 0.8) {
      all.forEach((n, i) => {
        n.quaternion.copy(saved[i][0]);
        n.position.copy(saved[i][1]);
      });
      if (oldState) hipBendState.set(hips, oldState);
    }
    vrm.scene.updateMatrixWorld(true);
  }

  /** 腰と脚だけを初期姿勢に戻す(腕・体幹などは、今の姿勢のまま) */
  _resetLower(vrm) {
    const hm = vrm.humanoid;
    const lower = new Set([
      hm.getNormalizedBoneNode("hips"),
      ...["left", "right"].flatMap((sd) =>
        ["UpperLeg", "LowerLeg", "Foot"].map((n) =>
          hm.getNormalizedBoneNode(`${sd}${n}`)
        )
      ),
    ]);
    const all = Object.keys(hm.humanBones)
      .map((nm) => hm.getNormalizedBoneNode(nm)).filter(Boolean);
    const snap = all.map((n) => [n.quaternion.clone(), n.position.clone()]);
    hm.resetNormalizedPose();
    all.forEach((n, i) => {
      if (lower.has(n)) return;
      n.quaternion.copy(snap[i][0]);
      n.position.copy(snap[i][1]);
    });
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 手と足を同時に指定していて、落ち着いた解で届かない目標があるとき、初期姿勢から(足を先に置いて)解き直す。
   * 手に合わせて曲がった姿勢から始めると、足を置くあいだに体が床へ沈み、接地で持ち上がって、手が床から離れる。
   * 解き直した姿勢は、数フレーム分(接地の持ち上げも含めて)落ち着かせてから、明らかに良くなったときだけ採用する。
   * 解の悪さ(m)は、目標との最大の距離と、床の下へ沈んだ深さ。同じ目標では 1 回だけ。
   * @returns {boolean} 解き直しの続きが必要か
   */
  _retryTogether(vrm, enabled, canMove) {
    let pending = false;
    if (enabled.length > 1) {
      pending = this._retryTogetherOnce(vrm, enabled, canMove, false, false);
    }
    // それでも届かなければ、腰から前に折る(前屈)を使いやすくして解き直す。しゃがむより前屈のほうが、足首の可動域の中で床の低い所へ届く
    pending = this._retryTogetherOnce(vrm, enabled, canMove, true, false) ||
      pending;
    // 手と足を指定していて、まだ届かなければ、手の解き方の記憶も捨てて、時間をかけて解き直す
    const lowHands = enabled.length > 1 &&
      enabled.every(([chain, e]) =>
        !IK_CHAINS[chain].foot && e.target.y < floorOf(vrm) + LOW_HANDS
      );
    if (
      (enabled.length === 1 && enabled[0][1].target.y < floorOf(vrm) + 0.3) ||
      lowHands ||
      enabled.some(([chain]) => IK_CHAINS[chain].foot)
    ) {
      pending = this._retryTogetherOnce(vrm, enabled, canMove, false, true) ||
        pending;
      pending = this._retryTogetherOnce(vrm, enabled, canMove, true, true) ||
        pending;
      // 手と足が近いときは、腰・背骨・膝の曲げ方で届くかどうかがほぼ決まる。上体を前に倒した姿勢を、先に作ってから解く
      if (lowHands || enabled.some(([chain]) => IK_CHAINS[chain].foot)) {
        for (let i = 0; i < LEAN_SEEDS.length; i++) {
          pending = this._retryTogetherOnce(
            vrm,
            enabled,
            canMove,
            true,
            true,
            i,
          ) || pending;
        }
      }
    }
    return pending;
  }

  /**
   * @param {boolean} fold 前屈を使いやすくするか
   * @param {boolean} forget 手の解き方の記憶(保持した腕の姿勢・止まった判定など)を捨てて、長めに解くか
   */
  _retryTogetherOnce(vrm, enabled, canMove, fold, forget, lean = -1) {
    const keyName = (fold ? "ikFoldKey" : "ikTogetherKey") +
      (forget ? "Forget" : "") + (lean >= 0 ? `Lean${lean}` : "");
    const feet = enabled.filter(([chain]) => IK_CHAINS[chain].foot);
    if (feet.length === enabled.length) return false;
    const u = vrm.scene.userData;
    const lowest = () => {
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      return this._callbacks.getLowestY?.(vrm) ?? null;
    };
    const worst = () => {
      const low = lowest();
      const under = low === null ? 0 : Math.max(0, floorOf(vrm) - low - 0.005);
      return under + enabled.reduce(
        (m, [chain, e]) => Math.max(m, this._contactMiss(vrm, chain, e)),
        0,
      );
    };
    const before = worst();
    if (before <= RETRY_ERROR) return false;
    // 目標の位置は、仕上げで数 mm 動くので、3 cm 単位で同じかどうかを見る(動くたびに、解き直さない)
    const key = enabled.map(([chain, e]) =>
      chain + e.target.toArray().map((v) => Math.round(v / 0.03)).join()
    ).join("|");
    if (u[keyName] === key) return false;
    // 失敗したときに、解く前へ完全に戻すための記憶(姿勢・腰の状態・モデルの位置・目標ごとの解き方の記憶)
    const snap = this._snapshot(vrm);
    const hipsNode = vrm.humanoid.getNormalizedBoneNode("hips");
    const hipState = hipBendState.get(hipsNode); // 戻したあとに、腰の基準の姿勢を作り直させないため
    const hip = hipOffset(vrm);
    const saved = enabled.map(([, e]) => ({ ...e }));
    const userData = { ...u };
    this._resetLower(vrm);
    for (const [chain, e] of enabled) {
      for (const j of specFor(vrm, chain, e.part).joints) {
        vrm.humanoid.getNormalizedBoneNode(j.bone)?.quaternion.identity();
      }
    }
    settleHipBend(vrm, new THREE.Vector3());
    vrm.scene.updateMatrixWorld(true);
    u.groundLift = 0;
    vrm.scene.position.y -= userData.groundLift || 0;
    if (forget) {
      for (const [, e] of enabled) {
        e.hold = e.good = null;
        e.holdSwing = undefined;
        this._resetSolveState(vrm, e);
      }
    }
    if (lean >= 0) {
      const [hips, spine, chest, upperChest, upperLeg, lowerLeg] =
        LEAN_SEEDS[lean];
      const pitch = (bone, deg) =>
        vrm.humanoid.getNormalizedBoneNode(bone)?.quaternion.setFromEuler(
          new THREE.Euler(deg * Math.PI / 180, 0, 0),
        );
      pitch("hips", hips);
      pitch("spine", spine);
      pitch("chest", chest);
      pitch("upperChest", upperChest);
      for (const side of ["left", "right"]) {
        pitch(`${side}UpperLeg`, upperLeg);
        pitch(`${side}LowerLeg`, lowerLeg);
      }
      vrm.scene.updateMatrixWorld(true);
    }
    // 足を先に置いてから、全部を解く。接地の持ち上げ(アプリがフレームごとにすること)も、同じように行う
    if (feet.length) this._solveAll(vrm, feet, canMove);
    let stable = false; // 解き直した姿勢が、解いても動かなくなったか(ゆれ続ける解は採用しない)
    HIP_BEND_AXES.x = fold ? HIP_BEND_FOLD : HIP_BEND_DEFAULT;
    for (
      let i = 0;
      i < (forget ? TOGETHER_FRAMES_LONG : TOGETHER_FRAMES);
      i++
    ) {
      const sigNow = this._signature(vrm, enabled);
      this._solveAll(vrm, enabled, canMove);
      const low = lowest();
      if (low !== null) {
        const lift = u.groundLift || 0;
        const needed = Math.max(0, lift - low);
        vrm.scene.position.y += needed - lift;
        u.groundLift = needed;
        vrm.scene.updateMatrixWorld(true);
      }
      if (this._signature(vrm, enabled) === sigNow) {
        stable = true;
        break;
      }
    }
    HIP_BEND_AXES.x = HIP_BEND_DEFAULT;
    u[keyName] = key;
    const after = worst();
    // 明らかに良くなったときだけ採用する。記憶を捨てた解き直しは、悪さが 5 cm 未満に収まって少しでも良くなれば採用する
    if (
      stable &&
      (after < before * 0.7 || (forget && after < before && after < 0.05))
    ) {
      return false;
    }
    this._restoreSnapshot(vrm, snap);
    if (hipState && hip) {
      // 腰の状態は、値だけを戻す(settleHipBend で脚を計算し直すと、足の鎖で決めた脚の姿勢が変わる)
      hipBendState.set(hipsNode, hipState);
      hipState.t.copy(hip);
      hipState.shift = hip.shift.slice();
      hipValues(hipsNode, hipState, hipState.sig);
    }
    enabled.forEach(([, e], i) => Object.assign(e, saved[i]));
    for (const k of Object.keys(u)) if (!(k in userData)) delete u[k];
    Object.assign(u, userData, { [keyName]: key });
    for (const [, e] of enabled) this._followAnchor(e);
    vrm.scene.updateMatrixWorld(true);
    return false;
  }

  /**
   * 目標に、どれだけ届いていないか(m)。手は、手のメッシュ(掌など)が目標にいちばん近づいた距離。
   * 手は、体の点(掌の中心)ではなく、メッシュで触れるので、メッシュで比べないと、実際の接触とずれる
   */
  _contactMiss(vrm, chain, e) {
    if (e.handPoints && e.part !== "fingers" && !IK_CHAINS[chain].foot) {
      const node = handPointsNode(vrm, chain, e.part);
      let d = Infinity;
      for (let k = 0; k < e.handPoints.length; k += 3) {
        _hv1.set(e.handPoints[k], e.handPoints[k + 1], e.handPoints[k + 2])
          .applyMatrix4(node.matrixWorld);
        d = Math.min(d, _hv1.distanceTo(e.target));
      }
      return d;
    }
    const end = getEndPoint(vrm, chain, e.part);
    return end ? end.position.distanceTo(e.target) : 0;
  }

  _targetKey(e) {
    return [...e.target.toArray(), e.roll ?? 0].map((v) => +v.toFixed(3))
      .join();
  }

  /** 腕を初期姿勢に戻して解き直し、今より明らかに良くなったときだけ、その姿勢にする */
  /** 腕の関節(肩・上腕・前腕・手首)が、可動域を出ている量(rad) */
  _armViolation(vrm, chain) {
    const side = IK_CHAINS[chain].side;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    return ["Shoulder", "UpperArm", "LowerArm", "Hand"].reduce(
      (a, b) =>
        a + boneViolation(
          vrm.humanoid.getNormalizedBoneNode(`${side}${b}`),
          `${side}${b}`,
          flip,
        ),
      0,
    );
  }

  _retryFromRest(vrm, chain, index, goals, bodySurface, e, currentErr) {
    const nodes = specFor(vrm, chain, e.part).joints
      .filter((j) => !BEND_BONES.includes(j.bone))
      .map((j) => vrm.humanoid.getNormalizedBoneNode(j.bone))
      .filter(Boolean);
    const all = new Set(
      goals.flatMap((g) => [
        ...specFor(vrm, g.chain, g.part).joints.map((j) =>
          vrm.humanoid.getNormalizedBoneNode(j.bone)
        ),
        ...(g.part === "fingers"
          ? FINGER_KEYS.flatMap((k) =>
            FINGER_JOINTS[k].map(([n]) =>
              vrm.humanoid.getNormalizedBoneNode(
                `${IK_CHAINS[g.chain].side}${n}`,
              )
            )
          )
          : []),
      ]),
    );
    const keep = [...all].filter(Boolean);
    const saved = keep.map((n) => n.quaternion.clone());
    const savedHip = hipOffset(vrm);
    // 初期姿勢から、そのまま解く → 目標の手前を経由して解く、の順に試す。今より明らかに良くなったときだけ採用する
    let adopted = false;
    // 体幹についた目標は、体幹を動かすと目標ごと動いて、いつまでも届かず揺れ続けるので、体幹は動かさない
    // relax: 可動域を無視して、まず目標に届かせ、可動域を少しずつ戻しながら解き直す(はじめから可動域の中だけで探すと、肘を置ける場所が狭くて届かない)
    const seeds = e.anchor?.trunk
      ? ["rest", "via", "relax"]
      : ["rest", "via", "relax", "free"];
    // 体の点: 深く座った腰・脚も初期姿勢に戻して解く(戻さないと、座った姿勢から腰が上がらず、高い目標に届かない)
    const hmR = vrm.humanoid;
    const hipsR = hmR.getNormalizedBoneNode("hips");
    const legReset = IK_CHAINS[chain].body
      ? [
        hipsR,
        ...["left", "right"].flatMap((sd) =>
          ["UpperLeg", "LowerLeg", "Foot"].map((n) =>
            hmR.getNormalizedBoneNode(`${sd}${n}`)
          )
        ),
      ].filter(Boolean)
      : [];
    const legSaved = legReset.map((
      n,
    ) => [n.quaternion.clone(), n.position.clone()]);
    const legState = hipBendState.get(hipsR);
    if (legReset.length) {
      const all = Object.keys(hmR.humanBones).map((nm) =>
        hmR.getNormalizedBoneNode(nm)
      ).filter(Boolean);
      const snap = all.map((n) => [n.quaternion.clone(), n.position.clone()]);
      hmR.resetNormalizedPose();
      all.forEach((n, i) => {
        if (legReset.includes(n)) return;
        n.quaternion.copy(snap[i][0]);
        n.position.copy(snap[i][1]);
      });
      vrm.scene.updateMatrixWorld(true);
    }
    const target0 = e.target.clone();
    const started = performance.now();
    for (const seed of seeds) {
      e.target.copy(target0);
      e.marker.position.copy(target0);
      // 1 回の解き直しで、画面が止まりすぎないよう、時間の上限を超えたら、残りの試しはやめる
      if (seed !== seeds[0] && performance.now() - started > RETRY_BUDGET_MS) {
        break;
      }
      // free: 体幹を固定していると届かないときの最後の手段として、体幹も動かして解く
      const gs = seed === "free"
        ? goals.map((g) => ({ ...g, lockTrunk: false }))
        : goals;
      nodes.forEach((n) => n.quaternion.identity());
      vrm.scene.updateMatrixWorld(true);
      if (seed === "via" && e.normal) {
        const via = goals.map((g, i) =>
          i === index
            ? {
              ...g,
              target: {
                ...g.target,
                position: e.target.clone().addScaledVector(
                  e.normal,
                  VIA_DISTANCE,
                ),
              },
            }
            : g
        );
        for (let pass = 0; pass < 2; pass++) solveChains(vrm, via, bodySurface);
      }
      let results = null;
      try {
        if (seed === "relax") {
          for (const slack of RELAX_STEPS) {
            limitSlack = slack;
            solveChains(vrm, gs, bodySurface);
          }
          limitSlack = 0;
        }
        for (let pass = 0; pass < 2; pass++) {
          results = solveChains(vrm, gs, bodySurface);
        }
      } finally {
        limitSlack = 0;
      }
      // 体の部位に付けた目標は、体が動けば、目標も一緒に動く。解いたあとに目標が動いた分は、届いていない分として数える
      // (腰を大きく曲げて届かせても、目標が腰についていって逃げるなら、届いたことにならない)
      let drift = 0;
      if (e.anchor && this._ownAnchor(vrm, e)) {
        vrm.scene.updateMatrixWorld(true);
        this._followAnchor(e);
        drift = e.target.distanceTo(target0);
      }
      // 床の下へ出る姿勢は、体が持ち上がって目標が逃げるので、出た分も、届いていない分として数える(指が床へ入る手首の向きなど)
      let under = 0;
      if (results && this._callbacks.getLowestY) {
        vrm.humanoid.update();
        vrm.scene.updateMatrixWorld(true);
        const low = this._callbacks.getLowestY(vrm);
        if (low !== null) {
          under = Math.max(0, floorOf(vrm) - low - FLOOR_MARGIN);
        }
      }
      if (
        results &&
        results[index].posErr + 2 * results[index].depth + drift + under <
          currentErr * 0.5 &&
        // 可動域を広げて解いた姿勢は、可動域の中へ戻ったものだけ使う
        (seed !== "relax" || this._armViolation(vrm, chain) <= RELAX_VIOLATION)
      ) {
        adopted = true;
        break;
      }
    }
    if (adopted) {
      e.stuck = 0;
    } else {
      e.target.copy(target0);
      e.marker.position.copy(target0);
      keep.forEach((n, i) => n.quaternion.copy(saved[i]));
      legReset.forEach((n, i) => {
        n.quaternion.copy(legSaved[i][0]);
        n.position.copy(legSaved[i][1]);
      });
      if (legState) hipBendState.set(hipsR, legState);
      settleHipBend(vrm, savedHip);
    }
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 腰を曲げたりしゃがんだりしても手が届かない目標があれば、目標のほうを向いて、目標から(水平に)腕の長さ × ratio の
   * 位置へ、体ごと(足の位置ごと)移動する。体についた目標(自分の体の上)は、移動しても変わらないので対象外。
   * @returns {boolean} 体の位置や向きを動かしたか
   */
  /**
   * 立ち位置(足元の水平位置 x, z)に、物や他のモデルの体がないか。
   * 物は、箱(おおまかな大きさ)で、他のモデルは、腰を中心にした円柱で調べる
   */
  _stanceFree(obstacles, x, z, floor, top, radius = STANCE_RADIUS) {
    if (!obstacles) return true;
    for (const box of obstacles.boxes) {
      if (box.max.y < floor + STANCE_LOW || box.min.y > floor + top) continue;
      const dx = Math.max(box.min.x - x, 0, x - box.max.x);
      const dz = Math.max(box.min.z - z, 0, z - box.max.z);
      if (Math.hypot(dx, dz) < radius) return false;
    }
    for (const c of obstacles.cylinders) {
      if (Math.hypot(x - c.x, z - c.z) < c.r + radius) return false;
    }
    return true;
  }

  /**
   * 目標(tx, tz)から radii の距離のどこかで、障害物のない立ち位置のうち、今の位置(hx, hz)にいちばん近いものを探す。
   * すでに desired(x, z)が空いていれば、それを返す。空いたところがなければ、desired のまま(体がめり込むが、届くことを優先する)
   */
  _freeStance(vrm, desired, target, radii, here) {
    const obstacles = this._callbacks.getObstacles?.(vrm);
    if (!obstacles) return desired;
    const floor = vrm.scene.position.y;
    const hips = vrm.humanoid.getNormalizedBoneNode("hips");
    const top = Math.max(0.5, (hips?.getWorldPosition(_v1).y ?? 1) - floor) * 2;
    if (this._stanceFree(obstacles, desired.x, desired.z, floor, top)) {
      return desired;
    }
    let best = null;
    let bestDist = Infinity;
    for (const r of radii) {
      for (let a = 0; a < Math.PI * 2 - 1e-6; a += STANCE_STEP) {
        const x = target.x + Math.cos(a) * r, z = target.z + Math.sin(a) * r;
        if (!this._stanceFree(obstacles, x, z, floor, top)) continue;
        const d = Math.hypot(x - here.x, z - here.z);
        if (d < bestDist) {
          bestDist = d;
          best = { x, z };
        }
      }
    }
    return best ?? desired;
  }

  /**
   * 足が届かない目標があれば、その足の付け根から、確実に届く距離まで、モデルを水平に動かす(向きは変えない)。
   * 届かないまま解き続けると、姿勢が定まらずにぷるぷるするので、先に届く位置へ動く
   */
  /** 置いた物(箱)の中に立っているとき、手の目標の近くの、物の外へ出る */
  _leaveObstacle(vrm, active) {
    const obstacles = this._callbacks.getObstacles?.(vrm);
    if (!obstacles?.boxes.length) return false;
    const hips = vrm.humanoid.getNormalizedBoneNode("hips");
    if (!hips) return false;
    const here = hips.getWorldPosition(new THREE.Vector3());
    const floor = vrm.scene.position.y;
    const top = Math.max(0.5, here.y - floor) * 2;
    if (
      this._stanceFree(
        { boxes: obstacles.boxes, cylinders: [] },
        here.x,
        here.z,
        floor,
        top,
        STANCE_INSIDE,
      )
    ) return false;
    const hand = active.find(([chain]) => chain.endsWith("Hand"));
    if (!hand) return false;
    const target = this._aim(vrm, active, hand[1]);
    const spot = this._freeStance(vrm, here, target, STANCE_LEAVE_RADII, here);
    if (!this._standAt(vrm, spot, target)) return false; // 目標のほうを向いて立つ
    vrm.scene.updateMatrixWorld(true);
    return true;
  }

  /**
   * 両足を置く場所が、床より高い(物の上など)とき、モデルをその高さまで持ち上げる(低いほうの足に合わせる。もう片方は脚で届かせる)。
   * 床に戻したときは、床まで下げる
   */
  _liftToFeet(vrm, feet) {
    const y = Math.min(...feet.map(([, e]) => e.target.y));
    const lift = y - vrm.scene.position.y;
    if (Math.abs(lift) < 1e-4) return;
    vrm.scene.position.y = y;
    vrm.scene.userData.groundLift = 0; // 接地の持ち上げ量とは別に、ここで高さを決めたので、重ねて引かれないようにする
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 膝・すねを他のモデルなどの面に付けるとき、先に「向きのフィット」と「近づく距離」を決める。
   * 触れる点の外向きが、目標の面のほうを向くよう体を水平に回し、脚の長さの半分強だけ離れた、面の前に立つ
   * (近すぎると、脚を動かす自由度がなくなる)。目標ごとに 1 回だけ行い、あとの微調整は IK に任せる
   */
  _faceTarget(vrm, chain, e) {
    if (!e.normal || Math.abs(e.normal.y) > 0.7) return;
    if (!e.anchor || this._ownAnchor(vrm, e)) return; // 他のモデルなど、動く相手に付けるときだけ
    const key = this._targetKey(e);
    if (e.stanceKey === key) return;
    e.stanceKey = key;
    const nh = e.normal.clone().setY(0);
    if (nh.length() < 0.3) return;
    nh.normalize();
    const hm = vrm.humanoid;
    const side = IK_CHAINS[chain].side;
    const hips = hm.getNormalizedBoneNode("hips");
    const shin = hm.getNormalizedBoneNode(`${side}LowerLeg`);
    const upper = hm.getNormalizedBoneNode(`${side}UpperLeg`);
    const foot = hm.getNormalizedBoneNode(`${side}Foot`);
    if (!hips || !shin || !upper || !foot) return;
    const from = bodyFrom.get(vrm);
    const own = (n) => n.getWorldPosition(new THREE.Vector3());
    // 触れる点の外向き。選んだ点があればその法線、なければ体の正面(すねは前を向く)
    let out;
    if (from?.n) {
      const bone = hm.getNormalizedBoneNode(from.bone);
      out = from.n.clone().applyQuaternion(
        (bone ?? shin).getWorldQuaternion(new THREE.Quaternion()),
      );
    } else {
      const l = hm.getNormalizedBoneNode("leftUpperLeg");
      const r = hm.getNormalizedBoneNode("rightUpperLeg");
      if (!l || !r) return;
      out = own(l).sub(own(r)).cross(_v1.set(0, 1, 0));
    }
    out.y = 0;
    if (out.lengthSq() < 0.09) return; // 外向きがほぼ上下なら、向きは決められない
    out.normalize();
    // 外向きが、面の法線の逆(面に向かう)になるよう、Y 軸まわりに回す
    const want = nh.clone().negate();
    const angle = Math.atan2(
      out.z * want.x - out.x * want.z,
      out.x * want.x + out.z * want.z,
    );
    vrm.scene.rotateOnWorldAxis(_v1.set(0, 1, 0), angle);
    vrm.scene.updateMatrixWorld(true);
    // 回したあと、腰を目標の面の前、脚の長さの半分強の距離へ
    const length = own(upper).distanceTo(own(shin)) +
      own(shin).distanceTo(own(foot));
    const spot = e.target.clone().addScaledVector(nh, length * 0.6);
    const here = own(hips);
    spot.y = here.y;
    const free = this._freeStance(
      vrm,
      spot,
      e.target,
      [0.6, 0.8, 1].map((k) => length * k),
      here,
    );
    vrm.scene.position.x += free.x - here.x;
    vrm.scene.position.z += free.z - here.z;
  }

  /**
   * 足の裏などを置くとき、その足が動かしやすい向きに体を向ける。
   * 足がいちばん動かしやすいのは前方向で、横は腰を開いた外側まで。左足を右へ、足を後ろへ無理に向けず、
   * 目標が脚の付け根から見て、前(と少し外側)になるように、先に体を回す。目標ごとに 1 回だけ行う
   */
  _faceFoot(vrm, chain, e, alone = false) {
    if (!e.target || this._ownAnchor(vrm, e)) return;
    const key = this._targetKey(e);
    if (e.stanceKey === key) return;
    e.stanceKey = key;
    const hm = vrm.humanoid;
    const side = IK_CHAINS[chain].side;
    const l = hm.getNormalizedBoneNode("leftUpperLeg");
    const r = hm.getNormalizedBoneNode("rightUpperLeg");
    const root = hm.getNormalizedBoneNode(`${side}UpperLeg`);
    const knee = hm.getNormalizedBoneNode(`${side}LowerLeg`);
    const foot = hm.getNormalizedBoneNode(`${side}Foot`);
    if (!l || !r || !root || !knee || !foot) return;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const length = pos(root).distanceTo(pos(knee)) +
      pos(knee).distanceTo(pos(foot));
    const geom = () => {
      const lat = pos(l).sub(pos(r));
      lat.y = 0;
      lat.normalize();
      const fwd = lat.clone().cross(_v1.set(0, 1, 0)).normalize();
      const from = pos(root);
      const d = e.target.clone().sub(from);
      d.y = 0;
      const dist = d.length();
      d.divideScalar(Math.max(dist, 1e-6));
      return { lat, fwd, from, d, dist };
    };
    const sgn = side === "left" ? 1 : -1;
    let g = geom();
    // 足が動かしやすい範囲: 脚の付け根から、前(と少し外側)へ、脚の長さの 0.3〜0.8 倍
    const a = g.d.dot(g.fwd), b = g.d.dot(g.lat) * sgn;
    const aimed = a > 0.5 && b > -0.3;
    const near = g.dist > 0.3 * length && g.dist < 0.8 * length;
    const crouched = pos(l).y - vrm.scene.position.y < 0; // 腰の高さは、下で見る
    void crouched;
    if (aimed && near) return;
    if (g.dist - 0.55 * length > BODY_MOVE_MAX * bodyScale(vrm)) return; // 遠すぎる場所へは、向き直ることも近づくこともしない
    if (alone) {
      // 前の目標でしゃがんだ・回った姿勢から始めると、解けないことが多いので、立ち姿に戻してから立ち位置を決める
      this._resetLower(vrm);
      g = geom();
    }
    const out = 10 * Math.PI / 180;
    const want = g.fwd.clone().multiplyScalar(Math.cos(out)).addScaledVector(
      g.lat,
      sgn * Math.sin(out),
    );
    if (!(g.d.dot(g.fwd) > 0.5 && g.d.dot(g.lat) * sgn > -0.3)) {
      const angle = Math.atan2(
        g.d.z * want.x - g.d.x * want.z,
        g.d.x * want.x + g.d.z * want.z,
      );
      vrm.scene.rotateOnWorldAxis(_v1.set(0, 1, 0), angle);
      vrm.scene.updateMatrixWorld(true);
      const after = pos(root); // 脚の付け根の位置は変えずに、その場で回る
      vrm.scene.position.x += g.from.x - after.x;
      vrm.scene.position.z += g.from.z - after.z;
      vrm.scene.updateMatrixWorld(true);
      g = geom();
    }
    if (!near) {
      // 脚の長さの半分強の距離に立つ(近すぎても遠すぎても、足を動かす自由度が減る)
      const want2 = Math.max(0.1, 0.55 * length);
      const dh = Math.max(0, e.target.y - vrm.scene.position.y);
      const horizontal = Math.sqrt(
        Math.max(0.01, want2 * want2 - dh * dh * 0.5),
      );
      vrm.scene.position.x += g.d.x * (g.dist - horizontal);
      vrm.scene.position.z += g.d.z * (g.dist - horizontal);
      vrm.scene.updateMatrixWorld(true);
    }
  }

  _moveToFoot(vrm, feet) {
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    let move = null;
    let moveTarget = null;
    let moveRadii = null;
    let most = 0;
    for (const [chain, e] of feet) {
      const side = IK_CHAINS[chain].side;
      const leg = ["UpperLeg", "LowerLeg", "Foot"].map((n) =>
        vrm.humanoid.getNormalizedBoneNode(`${side}${n}`)
      );
      if (leg.some((n) => !n)) continue;
      const root = pos(leg[0]);
      const length = root.distanceTo(pos(leg[1])) +
        pos(leg[1]).distanceTo(pos(leg[2]));
      // 足首は、足裏より FOOT_ANKLE_RATIO だけ上にある。腰も下げられるので、脚は少し余裕を見る
      const dy = root.y - (e.target.y + length * FOOT_ANKLE_RATIO) -
        length * FOOT_SQUAT_ALLOWANCE;
      const reach = Math.sqrt(
        Math.max(0, (length * FOOT_STAND_RATIO) ** 2 - Math.max(0, dy) ** 2),
      );
      const toTarget = e.target.clone().sub(root);
      toTarget.y = 0;
      const dist = toTarget.length();
      if (dist <= reach || dist - reach <= most) continue; // 水平に動いても高さが届かないときも、動かない
      if (dist - reach > BODY_MOVE_MAX * bodyScale(vrm)) continue; // 遠すぎる場所(何もない遠くの床など)へは、飛んでいかず、その場で動かせる範囲で合わせる
      most = dist - reach;
      move = toTarget.clone().multiplyScalar((dist - reach * 0.8) / dist);
      moveTarget = e.target;
      moveRadii = [0.8, 0.6, 0.4].map((k) => reach * k);
    }
    if (!move) return false;
    // 動き先に障害物があれば、足の目標から同じ距離の、空いたところへ変える
    const here = pos(vrm.humanoid.getNormalizedBoneNode("hips"));
    const desired = here.clone().add(move);
    const spot = this._freeStance(vrm, desired, moveTarget, moveRadii, here);
    vrm.scene.position.x += spot.x - here.x;
    vrm.scene.position.z += spot.z - here.z;
    return true;
  }

  /**
   * 向き直る先。手が複数あるときは、どれか 1 つの手のほうへ向くと、もう片方の手が横に逃げてしまうので、手の目標の真ん中を向く
   */
  _aim(vrm, active, e) {
    const hands = active.filter(([chain, en]) => {
      if (!chain.endsWith("Hand")) return false;
      for (let o = en.anchor?.node; o; o = o.parent) {
        if (o === vrm.scene) return false;
      }
      return true;
    });
    if (hands.length < 2) return e.target;
    const aim = new THREE.Vector3();
    for (const [, en] of hands) aim.add(en.target);
    return aim.multiplyScalar(1 / hands.length);
  }

  _moveToStance(vrm, active, results, ratio) {
    let worst = -1;
    let worstErr = WALK_TRIGGER;
    active.forEach(([chain, e], i) => {
      if (!chain.endsWith("Hand")) return;
      // 自分の体についた目標は、移動しても一緒に動くので、対象外
      for (let o = e.anchor?.node; o; o = o.parent) if (o === vrm.scene) return;
      if (results[i].posErr > worstErr) {
        worst = i;
        worstErr = results[i].posErr;
      }
    });
    if (worst < 0) return false;
    const [chain, e] = active[worst];
    const hm = vrm.humanoid;
    const side = IK_CHAINS[chain].side;
    const hips = hm.getNormalizedBoneNode("hips");
    const left = hm.getNormalizedBoneNode("leftUpperLeg");
    const right = hm.getNormalizedBoneNode("rightUpperLeg");
    const arm = ["UpperArm", "LowerArm", "Hand"].map((n) =>
      hm.getNormalizedBoneNode(`${side}${n}`)
    );
    if (!hips || !left || !right || arm.some((n) => !n)) return false;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const armLength = this._armReach(pos, arm, e.part);
    const aim = this._aim(vrm, active, e);
    const toTarget = aim.clone().sub(pos(hips));
    toTarget.y = 0;
    const dist = toTarget.length();
    const stand = armLength * ratio;
    if (dist <= stand) return false; // もう十分近い
    toTarget.multiplyScalar(1 / dist);
    // 立ち位置: 目標のほうへ stand だけ近づいた位置。そこに障害物があれば、目標から同じ(か少し近い)距離の、空いたところへ変える
    const here = pos(hips);
    const desired = here.clone().addScaledVector(toTarget, dist - stand);
    const spot = this._freeStance(
      vrm,
      desired,
      aim,
      STANCE_SHRINK.map((k) => stand * k),
      here,
    );
    return this._standAt(vrm, spot, aim);
  }

  /**
   * 体の点(お尻・背中)が、腰を動かしても届かないほど水平に離れていれば、目標の近くへ体ごと移動する。
   * 座るときは、足を前に出せるよう、目標より少し前(体の正面側)に、お尻を置く(腰は、そこから後ろへ動いて座る)
   */
  _moveOverBody(vrm, active) {
    const found = active.find(([chain, e]) =>
      IK_CHAINS[chain].body && !this._ownAnchor(vrm, e)
    );
    if (!found) return;
    const [chain, e] = found;
    const spec = specFor(vrm, chain, e.part);
    const hm = vrm.humanoid;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const hips = hm.getNormalizedBoneNode("hips");
    if (spec.armFrom) {
      // 腕の点: 手と同じく、腕が届く距離まで近づいて、目標のほうを向く(遠すぎるときは動かない)
      const arm = ["UpperArm", "LowerArm", "Hand"].map((n) =>
        hm.getNormalizedBoneNode(`${spec.side}${n}`)
      );
      if (!hips || arm.some((n) => !n)) return;
      const stand = this._armReach(pos, arm, "center") * BODY_ARM_STAND;
      const here = pos(hips);
      const to = e.target.clone().sub(here);
      to.y = 0;
      const dist = to.length();
      if (dist <= stand || dist - stand > BODY_MOVE_MAX * bodyScale(vrm)) {
        return;
      }
      const spot = here.clone().addScaledVector(
        to.multiplyScalar(1 / dist),
        dist - stand,
      );
      this._standAt(vrm, spot, e.target);
      vrm.scene.updateMatrixWorld(true);
      return;
    }
    const ep = getEndPoint(vrm, chain, e.part);
    if (!ep) return;
    const front = new THREE.Vector3(0, 0, 1).applyMatrix4(
      this._bodyFrame(vrm).setPosition(0, 0, 0),
    );
    front.y = 0;
    front.normalize();
    // 体の下側で触れる(お尻など)ときだけ、足を前に出せるよう、少し前に寄せる
    const back = ep.palmNormal.y < -0.5 ? BODY_SEAT_FRONT : 0;
    const delta = e.target.clone().addScaledVector(front, back).sub(
      ep.position,
    );
    delta.y = 0;
    // 近ければ動かない。遠すぎるときも、モデルが遠くへ飛んでいかないよう、動かない
    if (
      delta.length() < BODY_MOVE_TRIGGER ||
      delta.length() > BODY_MOVE_MAX * bodyScale(vrm)
    ) {
      return;
    }
    vrm.scene.position.add(delta);
    vrm.scene.updateMatrixWorld(true);
  }

  /** 体を横たえた姿勢にしているか(横たえたあとに、モデルの向きを手で変えられていたら、横たえていないものとして扱う) */
  _lying(vrm) {
    const u = vrm.scene.userData;
    if (!u.ikPosture) return false;
    if (u.ikLieQ && u.ikLieQ.angleTo(vrm.scene.quaternion) < 1e-3) return true;
    delete u.ikPosture;
    delete u.ikFloorY;
    return false;
  }

  /** 自分の体についていない目標のうち、届いていないものがあるか */
  _isUnreached(active, results) {
    return active.some(([chain, e], i) => {
      if (!chain.endsWith("Hand") || e.anchor) return false;
      return results[i].posErr > RETRY_ERROR;
    });
  }

  /** 肩から腕を伸ばしても届かないほど低い、手の目標の数 */
  _lowCount(vrm, active) {
    const hm = vrm.humanoid;
    return active.filter(([chain, e]) => {
      if (!chain.endsWith("Hand") || e.anchor) return false;
      const side = IK_CHAINS[chain].side;
      const arm = ["UpperArm", "LowerArm", "Hand"].map((n) =>
        hm.getNormalizedBoneNode(`${side}${n}`)
      );
      if (arm.some((n) => !n)) return false;
      const pos = (n) => n.getWorldPosition(new THREE.Vector3());
      return pos(arm[0]).y - e.target.y > this._armReach(pos, arm, e.part);
    }).length;
  }

  /** 体の向きを表す回転行列(列: 左右・頭・正面)。頭は腰から頭、正面は(左脚 − 右脚)× 頭の向き */
  _bodyFrame(vrm) {
    const hm = vrm.humanoid;
    const pos = (n) =>
      hm.getNormalizedBoneNode(n).getWorldPosition(new THREE.Vector3());
    const up = pos("head").sub(pos("hips")).normalize();
    const front = pos("leftUpperLeg").sub(pos("rightUpperLeg")).cross(up);
    front.addScaledVector(up, -front.dot(up)).normalize();
    const lat = up.clone().cross(front);
    return new THREE.Matrix4().makeBasis(lat, up, front);
  }

  /** 腰・体幹・脚と、目標のある腕の関節を、初期姿勢に戻す(ほかのボーンは今のまま) */
  _resetBody(vrm, active) {
    const hm = vrm.humanoid;
    const all = Object.keys(hm.humanBones)
      .map((name) => [name, hm.getNormalizedBoneNode(name)])
      .filter(([, n]) => n);
    const reset = new Set([
      ...LIE_BONES,
      ...active.flatMap(([chain]) =>
        IK_CHAINS[chain].joints.map((j) => j.bone)
      ),
    ]);
    const saved = all.map((
      [, n],
    ) => [n.quaternion.clone(), n.position.clone()]);
    hm.resetNormalizedPose();
    all.forEach(([name, n], i) => {
      if (reset.has(name)) return;
      n.quaternion.copy(saved[i][0]);
      n.position.copy(saved[i][1]);
    });
  }

  /** 体の今の姿勢(ボーンと、モデルの位置・向き)を覚える / 戻す */
  /** 足首を、つま先が床(y=0)に入る手前まで、可動域の範囲で、つま先が下がる向きに曲げる */
  _extendAnkle(vrm, chain) {
    const side = IK_CHAINS[chain].side;
    const foot = vrm.humanoid.getNormalizedBoneNode(`${side}Foot`);
    const toes = vrm.humanoid.getNormalizedBoneNode(`${side}Toes`);
    const limit = getBoneLimit(`${side}Foot`);
    if (!foot || !toes || !limit) return;
    const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
    const eu = new THREE.Euler().setFromQuaternion(
      foot.quaternion,
      limit.order,
    );
    const floorY = vrm.scene.position.y + EXTEND_ANKLE_GAP;
    const toesY = (x) => {
      foot.quaternion.setFromEuler(
        new THREE.Euler(x * flip, eu.y, eu.z, limit.order),
      );
      foot.updateMatrixWorld(true);
      return toes.getWorldPosition(_v1).y;
    };
    const start = eu.x * flip;
    // つま先が下がる側の端へ向けて曲げる(可動域の符号の向きに頼らず、実際につま先が下がるほうを選ぶ)
    const end = toesY(limit.x[0]) < toesY(limit.x[1]) ? limit.x[0] : limit.x[1];
    const down = Math.sign(end - start); // 端へ向かう向き
    if (down === 0) return toesY(start);
    let best = start;
    if (toesY(end) >= floorY || toesY(start) < floorY) {
      best = toesY(end) >= floorY ? end : start;
    } else {
      let lo = start;
      let up = end;
      for (let i = 0; i < 12; i++) {
        const mid = (lo + up) / 2;
        if (toesY(mid) >= floorY) lo = mid;
        else up = mid;
      }
      best = lo;
    }
    toesY(best);
    vrm.scene.updateMatrixWorld(true);
  }

  _snapshot(vrm) {
    const hm = vrm.humanoid;
    const nodes = Object.keys(hm.humanBones)
      .map((name) => hm.getNormalizedBoneNode(name))
      .filter(Boolean);
    return {
      nodes,
      bones: nodes.map((n) => [n.quaternion.clone(), n.position.clone()]),
      q: vrm.scene.quaternion.clone(),
      p: vrm.scene.position.clone(),
    };
  }

  /**
   * 触れる相手(自分の体の部位)へ入り込んだ点を、外へ押し出す。
   * 触れる点を目標に付けたまま、入ってよい深さをなくして解き直し、目標から離れたり可動域を出たりするなら、元の姿勢へ戻す。
   */
  _release(vrm, feet) {
    const stuck = [];
    const own = feet.filter(([chain, e]) =>
      !limbPart(chain, e.part) && e.anchor && e.blocked !== ownKey(e) &&
      this._ownAnchor(vrm, e)
    );
    if (!own.length) return stuck;
    const surfaces = this._surfaces(vrm) ?? null;
    if (!surfaces) return stuck;
    const goals = feet.map(([chain, e]) => this._goal(chain, e));
    const dist = () =>
      own.map(([chain, e]) =>
        getEndPoint(vrm, chain, e.part).position.distanceTo(e.target)
      );
    const deepest = () =>
      own.map(([chain]) =>
        maxPenetration(vrm, {
          ...goals[feet.findIndex(([c]) => c === chain)],
          release: true,
          releasePoints: SCREEN_POINTS,
        }, surfaces)
      );
    vrm.scene.updateMatrixWorld(true);
    const before = deepest();
    if (before.every((d) => d <= RELEASE_DEPTH)) return stuck; // 入っていない
    const snap = this._snapshot(vrm);
    const d0 = dist();
    const goalsR = goals.map((g) => ({ ...g, release: true }));
    rotScale = RELEASE_ROT_SCALE; // 足の向きを少し緩めて、足を体から離す余地を作る
    try {
      for (let pass = 0; pass < RELEASE_PASSES; pass++) {
        solveChains(vrm, goalsR, surfaces);
      }
    } finally {
      rotScale = 1;
    }
    vrm.scene.updateMatrixWorld(true);
    const d1 = dist();
    const after = deepest();
    const ok = d1.every((d, i) => d <= d0[i] + RELEASE_DRIFT) &&
      own.every(([chain]) =>
        legViolation(vrm, IK_CHAINS[chain].side) <= LIMIT_TOLERANCE
      ) &&
      after.every((d, i) => d < before[i] || d <= RELEASE_DEPTH);
    if (!ok) {
      this._restoreSnapshot(vrm, snap);
      vrm.scene.updateMatrixWorld(true);
      after.splice(0, after.length, ...before);
      d1.splice(0, d1.length, ...d0);
    }
    // 押し出しても入ったままなら、足裏を少し傾けた姿勢を探す(面に垂直に当てると、足首からふくらはぎへ広がる脚に、足の裏の面が食い込むことがある)
    own.forEach(([chain, e], i) => {
      if (after[i] <= RELEASE_DEPTH || e.tiltKey === ownKey(e)) return;
      e.tiltKey = ownKey(e);
      const gi = feet.findIndex(([c]) => c === chain);
      if (this._tiltClear(vrm, chain, e, goals[gi], surfaces)) {
        after[i] = maxPenetration(
          vrm,
          { ...goals[gi], release: true },
          surfaces,
        );
        d1[i] = getEndPoint(vrm, chain, e.part).position.distanceTo(e.target);
      }
    });
    own.forEach(([chain, e], i) => {
      const tried = e.seedKey === ownKey(e) || e.meetKey === ownKey(e);
      if (tried && after[i] > RELEASE_FAIL_DEPTH) stuck.push(chain);
    });
    return stuck;
  }

  /**
   * 足裏を面から少し傾けた姿勢のうち、触れる相手に入らないものを探して、その姿勢にする(位置は目標に合わせたまま)。
   * 式で求めた姿勢(analyticLeg)は、傾きも含めて、良い順に並んでいる。見つからなければ、姿勢は変えない
   * @returns {boolean} 見つかったとき true
   */
  _tiltClear(vrm, chain, e, goal, surfaces) {
    const side = IK_CHAINS[chain].side;
    const nodes = ["UpperLeg", "LowerLeg", "Foot"].map((n) =>
      vrm.humanoid.getNormalizedBoneNode(`${side}${n}`)
    );
    if (nodes.some((n) => !n)) return false;
    const saved = nodes.map((n) => n.quaternion.clone());
    const tg = goal.target;
    const list = analyticLeg(
      vrm,
      chain,
      e.part,
      tg.position,
      tg.palmNormal ?? soleDownVec,
    );
    const depthOf = (c) => {
      nodes[0].quaternion.copy(c.qu);
      nodes[1].quaternion.copy(c.ql);
      nodes[2].quaternion.copy(c.qf);
      vrm.scene.updateMatrixWorld(true);
      return maxPenetration(vrm, {
        ...goal,
        release: true,
        releasePoints: SCREEN_POINTS,
      }, surfaces);
    };
    // 今の姿勢より浅いもののうち、いちばん浅いもの(入らないものがあれば、良い順にいちばん先のもの)
    let best = null,
      bestDepth = maxPenetration(vrm, {
        ...goal,
        release: true,
        releasePoints: SCREEN_POINTS,
      }, surfaces);
    for (const c of list) {
      if (c.violation >= 0.01) continue; // 可動域を出る姿勢は使わない
      const d = depthOf(c);
      if (d < bestDepth) {
        best = c;
        bestDepth = d;
        if (d <= RELEASE_DEPTH) break;
      }
    }
    if (best) {
      depthOf(best);
      e.relaxed = {
        key: ownKey(e),
        palmNormal: best.palmNormal,
        fingerDir: best.fingerDir,
      };
      return true;
    }
    nodes.forEach((n, i) => n.quaternion.copy(saved[i]));
    vrm.scene.updateMatrixWorld(true);
    return false;
  }

  _restoreSnapshot(vrm, snap) {
    snap.nodes.forEach((n, i) => {
      n.quaternion.copy(snap.bones[i][0]);
      n.position.copy(snap.bones[i][1]);
    });
    vrm.scene.quaternion.copy(snap.q);
    vrm.scene.position.copy(snap.p);
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 立ったままでは届かないとき、体を横たえて(うつ伏せ・仰向け・横向き)届かせる。
   * 頭の向き(水平 8 方向)と腹の向き(下・上・左右)の候補を、肩から目標までの距離だけで絞り込み、
   * 残った少数だけを実際に解いて、いちばん良いものを採る。良くならなければ、元の姿勢に戻す。
   * 体はいちばん低い点が床に付く高さに置く。
   * @returns {object[]|null} 横たえて解いた結果。横たえなかったら null
   */
  _lieDown(vrm, active, goals, before) {
    const u = vrm.scene.userData;
    const key = active.map(([, e]) => this._targetKey(e)).join("|");
    if (u.ikLieKey === key) return null; // 同じ目標では、1 回だけ(重いので)
    u.ikLieKey = key;
    const lowestY = this._callbacks.getLowestY;
    if (!lowestY) return null;
    const hm = vrm.humanoid;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const hips = hm.getNormalizedBoneNode("hips");
    if (!hips) return null;
    // 体に付いていない手の目標だけで考える
    const hands = active
      .map(([chain, e], i) => ({ chain, e, i }))
      .filter(({ chain, e }) => chain.endsWith("Hand") && !e.anchor);
    if (!hands.length) return null;
    const upper = hands.map(({ chain }) =>
      hm.getNormalizedBoneNode(`${IK_CHAINS[chain].side}UpperArm`)
    );
    if (upper.some((n) => !n)) return null;
    const base = this._snapshot(vrm);
    const floor0 = (u.ikFloorY ?? base.p.y) - (u.groundLift || 0);
    const aim = hands.reduce((a, { e }) => a.add(e.target), new THREE.Vector3())
      .multiplyScalar(1 / hands.length);
    const toAim = aim.clone().sub(pos(hips));
    toAim.y = 0;
    if (toAim.lengthSq() < 1e-6) toAim.set(0, 0, 1);
    toAim.normalize();
    const reaches = hands.map(({ chain, e }) => {
      const arm = ["UpperArm", "LowerArm", "Hand"].map((n) =>
        hm.getNormalizedBoneNode(`${IK_CHAINS[chain].side}${n}`)
      );
      return this._armReach(pos, arm, e.part);
    });
    const meanReach = reaches.reduce((a, b) => a + b, 0) / reaches.length;
    const up = new THREE.Vector3(0, 1, 0);
    /** 候補の向きに体を置く。頭 h、腹の向き kind。戻り値は、肩から目標までの距離(腕の長さに対する割合)の並び */
    const place = (h, kind, exact = false) => {
      this._restoreSnapshot(vrm, base);
      this._resetBody(vrm, active);
      vrm.scene.updateMatrixWorld(true);
      const front = kind === "prone"
        ? new THREE.Vector3(0, -1, 0)
        : kind === "supine"
        ? new THREE.Vector3(0, 1, 0)
        : kind === "right"
        ? up.clone().cross(h) // 右を下にして寝る
        : h.clone().cross(up); // 左を下にして寝る
      const lat = h.clone().cross(front);
      const target = new THREE.Matrix4().makeBasis(lat, h, front);
      const turn = target.multiply(this._bodyFrame(vrm).transpose());
      vrm.scene.quaternion.premultiply(
        new THREE.Quaternion().setFromRotationMatrix(turn),
      );
      vrm.scene.updateMatrixWorld(true);
      // 両肩の中点を、目標の手前(水平)へ
      const mid = upper.reduce((a, n) => a.add(pos(n)), new THREE.Vector3())
        .multiplyScalar(1 / upper.length);
      vrm.scene.position.x += aim.x - toAim.x * LIE_SHOULDER_RATIO * meanReach -
        mid.x;
      vrm.scene.position.z += aim.z - toAim.z * LIE_SHOULDER_RATIO * meanReach -
        mid.z;
      vrm.scene.updateMatrixWorld(true);
      const low = exact ? lowestY(vrm) : this._boneLowestY(vrm);
      if (low !== null) vrm.scene.position.y += floor0 - low;
      vrm.scene.updateMatrixWorld(true);
      return hands.map(({ e }, k) =>
        pos(upper[k]).distanceTo(e.target) / reaches[k]
      );
    };
    // 簡単な判定: どの目標にも、肩から腕が届く
    const candidates = [];
    for (let k = 0; k < LIE_HEADINGS; k++) {
      const angle = (k * 2 * Math.PI) / LIE_HEADINGS;
      const h = new THREE.Vector3(Math.sin(angle), 0, Math.cos(angle));
      for (const kind of Object.keys(LIE_PREFERENCE)) {
        const ratios = place(h, kind);
        if (ratios.some((r) => r > 1)) continue;
        const score = ratios.reduce(
          (a, r) => a + Math.abs(r - LIE_SHOULDER_RATIO),
          0,
        ) + LIE_PREFERENCE[kind];
        candidates.push({ h, kind, score });
      }
    }
    candidates.sort((a, b) => a.score - b.score);
    const sum = (rs) => rs.reduce((a, r) => a + r.cost, 0);
    const locked = goals.map((g) => ({ ...g, lockTrunk: true }));
    let best = null;
    for (const cand of candidates.slice(0, LIE_CANDIDATES)) {
      place(cand.h, cand.kind, true);
      let results = null;
      let last = Infinity;
      for (let pass = 0; pass < LIE_PASSES; pass++) {
        results = solveChains(vrm, locked, this._surfaces(vrm) ?? null) ??
          results;
        if (results.every((r) => r.posErr < LIE_DONE_ERROR)) break;
        const now = sum(results);
        if (now > last * 0.9) break; // もう良くならない
        last = now;
      }
      if (!results) continue;
      const cost = sum(results);
      if (!best || cost < best.cost) {
        best = { ...cand, cost, snap: this._snapshot(vrm), results };
      }
    }
    if (!best || best.cost > sum(before) * 0.8) {
      this._restoreSnapshot(vrm, base);
      return null;
    }
    this._restoreSnapshot(vrm, best.snap);
    u.ikPosture = best.kind;
    u.ikUprightQ = base.q.clone();
    u.ikUprightP = base.p.clone();
    u.ikUprightLift = u.groundLift || 0;
    u.ikFloorY = floor0;
    u.ikLieBad = 0;
    u.ikLieQ = vrm.scene.quaternion.clone();
    u.ikLieBody = false;
    u.groundLift = 0; // 高さは、ここで床に合わせてある
    return best.results;
  }

  /** 目標が、このモデル自身の体についているか(他のモデルや、置いた物・床についていれば false) */
  _ownAnchor(vrm, e) {
    for (let o = e.anchor?.node; o; o = o.parent) {
      if (o === vrm.scene) return true;
    }
    return false;
  }

  /**
   * 体の点を、目標の面に付けられる向きにする。体の点には外向き(背中なら後ろ、お腹なら前、お尻なら下)があるので、
   * その向きが目標の面の向きと逆(面に向かう側)になるよう、体全体を最小の回転で向ける。
   * 背中を床に付ければ仰向け、お腹ならうつ伏せ、壁に付けるなら壁の方へ向き直る。お尻を上向きの面なら、回さない。
   * 回したあと、体の点が目標の真上(水平)に来るよう動かし、体のいちばん低い点を床に合わせてから解く。
   * 同じ目標では 1 回だけ試す。目標が変われば、いったん立ち姿に戻してから、あらためて向ける。
   * @returns 解いた結果。向けなかった(必要ない・良くならない)ときは before
   */
  /**
   * 体幹で目標に触れたあと、柔軟に動かせる腕を、床の下に入らない向きへ逃がす
   * (横向きに寝ると、下になる腕が床にめり込み、接地の補正でモデルごと持ち上げられて、触れたはずの腰が浮く)。
   * 候補の向き(今の向きを水平にしたもの・体の上下・前後・外側)から、床の上に収まり、いちばん小さく動かすものを選ぶ
   */
  _relieveArms(vrm, floorY) {
    const hm = vrm.humanoid;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const l = hm.getNormalizedBoneNode("leftUpperLeg");
    const r = hm.getNormalizedBoneNode("rightUpperLeg");
    const hips = hm.getNormalizedBoneNode("hips");
    const head = hm.getNormalizedBoneNode("head");
    if (!l || !r || !hips || !head) return;
    const lat = pos(l).sub(pos(r)).normalize(); // 体の左
    const up = pos(head).sub(pos(hips)).normalize(); // 体の上
    const fwd = lat.clone().cross(up).normalize(); // 体の前
    for (const side of ["left", "right"]) {
      const upper = hm.getNormalizedBoneNode(`${side}UpperArm`);
      const lower = hm.getNormalizedBoneNode(`${side}LowerArm`);
      const hand = hm.getNormalizedBoneNode(`${side}Hand`);
      if (!upper || !lower || !hand) continue;
      const lowest = () => {
        vrm.scene.updateMatrixWorld(true);
        const a = pos(upper), b = pos(lower), c = pos(hand);
        const tip = c.clone().add(c.clone().sub(b).setLength(0.1)); // 指先のぶん
        return Math.min(a.y, b.y, c.y, tip.y) - 0.04 - floorY; // 腕の太さのぶん
      };
      if (lowest() >= -0.005) continue;
      const u = pos(lower).sub(pos(upper)).normalize(); // いまの上腕の向き
      const sgn = side === "left" ? 1 : -1;
      const flat = u.clone().setY(0);
      const cands = [];
      if (flat.lengthSq() > 0.04) cands.push(flat.normalize());
      cands.push(
        up.clone().negate(),
        up.clone(),
        fwd.clone(),
        fwd.clone().negate(),
        lat.clone().multiplyScalar(sgn),
        lat.clone().multiplyScalar(-sgn),
      );
      const saved = [upper, lower, hand].map((n) => n.quaternion.clone());
      const aim = (d) => {
        saved.forEach((q, i) => [upper, lower, hand][i].quaternion.copy(q));
        vrm.scene.updateMatrixWorld(true);
        const cur = pos(lower).sub(pos(upper)).normalize();
        const q = new THREE.Quaternion().setFromUnitVectors(cur, d);
        const parentQ = upper.parent.getWorldQuaternion(new THREE.Quaternion());
        const worldQ = upper.getWorldQuaternion(new THREE.Quaternion());
        upper.quaternion.copy(parentQ.invert().multiply(q).multiply(worldQ));
        lower.quaternion.identity(); // 肘・手首は、まっすぐにする
        hand.quaternion.identity();
      };
      let pick = null;
      for (const d of cands) {
        aim(d);
        const low = lowest();
        const turn = u.angleTo(d);
        const ok = low >= -0.005;
        if (
          !pick || (ok && !pick.ok) ||
          (ok === pick.ok && (ok ? turn < pick.turn : low > pick.low))
        ) {
          pick = { d, low, turn, ok };
        }
      }
      aim(pick.d);
    }
    vrm.scene.updateMatrixWorld(true);
  }

  /**
   * 寝たとき、頭が床の下に入るなら、首と頭を床から離す向きへ傾ける(腰を床に付けたまま、頭だけ持ち上げる)
   * 首と頭を合わせて 40°まで。それでも入るぶんは、接地の機能が少しだけ持ち上げる
   */
  _relieveHead(vrm, floorY) {
    const hm = vrm.humanoid;
    const neck = hm.getNormalizedBoneNode("neck");
    const head = hm.getNormalizedBoneNode("head");
    const l = hm.getNormalizedBoneNode("leftUpperLeg");
    const r = hm.getNormalizedBoneNode("rightUpperLeg");
    if (!neck || !head || !l || !r) return;
    const rawHead = hm.getRawBoneNode("head");
    const verts = [];
    vrm.scene.traverse((o) => {
      if (!o.isSkinnedMesh || !o.visible) return;
      const si = o.geometry.attributes.skinIndex;
      const sw = o.geometry.attributes.skinWeight;
      const idx = [];
      for (let v = 0; v < si.count; v++) {
        let w = 0;
        for (let k = 0; k < 4; k++) {
          if (o.skeleton.bones[si.getComponent(v, k)] === rawHead) {
            w += sw.getComponent(v, k);
          }
        }
        if (w >= 0.95) idx.push(v);
      }
      if (idx.length) verts.push([o, idx]);
    });
    if (!verts.length) return;
    const p = new THREE.Vector3();
    const lowest = () => {
      vrm.scene.updateMatrixWorld(true);
      vrm.humanoid.update?.(); // 正規化ボーンの動きを、実際のボーンへ渡す
      vrm.scene.updateMatrixWorld(true);
      let m = Infinity;
      for (const [o, idx] of verts) {
        o.skeleton.update();
        for (let i = 0; i < idx.length; i += 3) { // 間引いて測る
          o.getVertexPosition(idx[i], p).applyMatrix4(o.matrixWorld);
          if (p.y < m) m = p.y;
        }
      }
      return m - floorY;
    };
    if (lowest() >= -0.002) return;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const lat = pos(l).sub(pos(r)).normalize(); // 体の左(左右の軸)
    const savedN = neck.quaternion.clone();
    const savedH = head.quaternion.clone();
    const turn = (node, base, angle) => {
      node.quaternion.copy(base);
      vrm.scene.updateMatrixWorld(true);
      const parentQ = node.parent.getWorldQuaternion(new THREE.Quaternion());
      const worldQ = node.getWorldQuaternion(new THREE.Quaternion());
      const R = new THREE.Quaternion().setFromAxisAngle(lat, angle);
      node.quaternion.copy(parentQ.invert().multiply(R).multiply(worldQ));
    };
    let best = { low: lowest(), a: 0 };
    for (const sign of [1, -1]) {
      for (let deg = 5; deg <= 40; deg += 5) {
        const a = sign * deg * Math.PI / 180;
        turn(neck, savedN, a * 0.5);
        turn(head, savedH, a * 0.5);
        const low = lowest();
        if (low > best.low) best = { low, a };
        if (low >= -0.002) break;
      }
    }
    turn(neck, savedN, best.a * 0.5);
    turn(head, savedH, best.a * 0.5);
    vrm.humanoid.update?.();
    vrm.scene.updateMatrixWorld(true);
  }

  _alignBody(vrm, active, goals, before) {
    const u = vrm.scene.userData;
    const index = active.findIndex(([chain, e]) =>
      IK_CHAINS[chain].body && !specFor(vrm, chain, e.part).armFrom &&
      !this._ownAnchor(vrm, e) && e.normal
    );
    const mine = this._lying(vrm) && u.ikLieBody;
    if (index < 0) {
      if (!mine) return before;
      this._standUp(vrm, active); // その目標がなくなった
      for (const [, e] of active) this._followAnchor(e);
      return solveChains(vrm, goals, this._surfaces(vrm) ?? null) ?? before;
    }
    const [chain, e] = active[index];
    const key = this._targetKey(e);
    if (u.ikLieBodyKey === key) return before; // 同じ目標では、1 回だけ
    let results = before;
    if (mine) {
      this._standUp(vrm, active);
      for (const [, x] of active) this._followAnchor(x);
      results = solveChains(vrm, goals, this._surfaces(vrm) ?? null) ?? before;
    }
    u.ikLieBodyKey = key;
    const lowestY = this._callbacks.getLowestY;
    if (!lowestY) return results;
    const base = this._snapshot(vrm);
    const floor0 = (u.ikFloorY ?? base.p.y) - (u.groundLift || 0);
    // まっすぐ立った姿勢で、体の点の向きを測る
    this._resetBody(vrm, active);
    vrm.scene.updateMatrixWorld(true);
    const ep = getEndPoint(vrm, chain, e.part);
    const want = e.normal.clone().negate();
    if (!ep || ep.palmNormal.angleTo(want) < BODY_ALIGN_ANGLE) {
      this._restoreSnapshot(vrm, base);
      return results;
    }
    const q = new THREE.Quaternion().setFromUnitVectors(ep.palmNormal, want);
    if (ep.palmNormal.dot(want) < -0.999) {
      // 真後ろを向く: 水平な面なら上向きの軸まわり、そうでなければ体の横向きの軸まわりに半回転
      const axis = Math.abs(e.normal.y) < 0.9
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3().setFromMatrixColumn(this._bodyFrame(vrm), 0);
      q.setFromAxisAngle(axis, Math.PI);
    }
    vrm.scene.quaternion.premultiply(q);
    vrm.scene.updateMatrixWorld(true);
    const moved = getEndPoint(vrm, chain, e.part);
    if (moved) {
      vrm.scene.position.x += e.target.x - moved.position.x;
      vrm.scene.position.z += e.target.z - moved.position.z;
      // 床(や天井)のような水平な面なら、高さも目標に合わせる(横たわると、手足がぶら下がって邪魔なので、体の低さでは決めない)
      if (Math.abs(e.normal.y) > 0.7) {
        vrm.scene.position.y += e.target.y - moved.position.y;
      }
    }
    vrm.scene.updateMatrixWorld(true);
    if (Math.abs(e.normal.y) <= 0.7) {
      const low = lowestY(vrm);
      if (low !== null) vrm.scene.position.y += floor0 - low;
      vrm.scene.updateMatrixWorld(true);
    }
    const sum = (rs) => rs.reduce((a, r) => a + r.cost, 0);
    let best = null;
    let last = Infinity;
    let solved = null;
    for (let pass = 0; pass < LIE_PASSES; pass++) {
      solved = solveChains(vrm, goals, this._surfaces(vrm) ?? null) ?? solved;
      if (!solved || solved.every((r) => r.posErr < LIE_DONE_ERROR)) break;
      const now = sum(solved);
      if (now > last * 0.9) break; // もう良くならない
      last = now;
    }
    if (solved) {
      best = { cost: sum(solved), snap: this._snapshot(vrm), results: solved };
    }
    if (!best || best.cost > sum(results) * 0.8) {
      this._restoreSnapshot(vrm, base);
      return results;
    }
    this._restoreSnapshot(vrm, best.snap);
    this._relieveArms(vrm, floor0);
    this._relieveHead(vrm, floor0);
    u.ikPosture = "align";
    u.ikUprightQ = base.q.clone();
    u.ikUprightP = base.p.clone();
    u.ikUprightLift = u.groundLift || 0;
    u.ikFloorY = floor0;
    u.ikLieBad = 0;
    u.ikLieQ = vrm.scene.quaternion.clone();
    u.ikLieBody = true;
    u.groundLift = 0;
    return best.results;
  }

  /** 体のいちばん低い点の高さの目安(ボーンの位置から、太さを引いたもの)。候補を絞り込むときの、軽い見積もり */
  _boneLowestY(vrm) {
    const hm = vrm.humanoid;
    let low = Infinity;
    for (const name of Object.keys(hm.humanBones)) {
      const n = hm.getNormalizedBoneNode(name);
      if (!n) continue;
      const r = /hips|spine|chest|neck|head/.test(name) ? 0.1 : 0.04;
      low = Math.min(low, n.getWorldPosition(_v1).y - r);
    }
    return low;
  }

  /** 横たえた体を、立ち姿に戻す(向きと位置は、横たえる前のところ) */
  _standUp(vrm, active) {
    const u = vrm.scene.userData;
    if (!u.ikPosture) return;
    this._resetBody(vrm, active);
    vrm.scene.quaternion.copy(u.ikUprightQ);
    vrm.scene.position.copy(u.ikUprightP);
    u.groundLift = u.ikUprightLift;
    delete u.ikPosture;
    delete u.ikFloorY;
    delete u.ikLieBody;
    delete u.ikLieBodyKey;
    vrm.scene.updateMatrixWorld(true);
  }

  /** 腰を spot(水平)へ動かし、目標(水平)のほうを向く。足元(モデルの原点)を軸に回してから動く */
  _standAt(vrm, spot, target) {
    const hm = vrm.humanoid;
    const hips = hm.getNormalizedBoneNode("hips");
    const left = hm.getNormalizedBoneNode("leftUpperLeg");
    const right = hm.getNormalizedBoneNode("rightUpperLeg");
    if (!hips || !left || !right) return false;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    // 体の正面(水平): 左脚の付け根 − 右脚の付け根 に、上向きを掛ける(左 × 上 = 正面)
    const front = pos(left).sub(pos(right)).cross(_v1.set(0, 1, 0));
    front.y = 0;
    if (front.lengthSq() < 1e-8) return false;
    front.normalize();
    const face = _v2.set(target.x - spot.x, 0, target.z - spot.z);
    if (face.lengthSq() < 1e-8) return false;
    face.normalize();
    const angle = Math.atan2(
      front.z * face.x - front.x * face.z,
      front.x * face.x + front.z * face.z,
    ); // 正面から目標へ(上から見て、Y 軸まわりの角度)
    vrm.scene.rotateOnWorldAxis(_v1.set(0, 1, 0), angle);
    vrm.scene.updateMatrixWorld(true);
    const moved = pos(hips); // 回してから、腰の位置を測り直して、立ち位置へ動く
    vrm.scene.position.x += spot.x - moved.x;
    vrm.scene.position.z += spot.z - moved.z;
    return true;
  }

  /**
   * 届いていても、腕が他のモデルの体(や自分の体)を突き抜けたままなら、目標のまわりの別の立ち位置を試す。
   * 近い順に試して、届いて、突き抜けない最初の位置を採る。どれも良くならなければ、元に戻す。
   * @returns {boolean} 立ち位置を変えて、解き直したか
   */
  _moveToClear(vrm, active, goals, bodySurface, results, enabled) {
    const others = bodySurface?.filter((e) => e.other);
    if (!others?.length) return false; // 他のモデルがいなければ、立ち位置を変えても、自分の体への入り込みは変わらない
    // 胴や脚が突き抜けているときも、立ち位置を変える(上体を倒して、他のモデルの上に覆いかぶさるときなど)
    const bodyDepth = () => this._bodyHits(vrm, enabled, others).depth;
    const bodyBlocked = bodyDepth() > BLOCK_DEPTH;
    let worst = -1;
    let worstDepth = BLOCK_DEPTH;
    active.forEach(([chain, e], i) => {
      if (!chain.endsWith("Hand")) return;
      for (let o = e.anchor?.node; o; o = o.parent) if (o === vrm.scene) return;
      if (results[i].depth > worstDepth) {
        worst = i;
        worstDepth = results[i].depth;
      }
    });
    if (worst < 0 && bodyBlocked) {
      worst = active.findIndex(([chain]) => chain.endsWith("Hand"));
    }
    if (worst < 0) return false;
    const [chain, e] = active[worst];
    // 同じ目標・同じ位置で、すでに探して見つからなかったなら、毎フレーム探し直さない(目標か位置が変わるまで)
    const key = e.target.toArray().map((v) => v.toFixed(3)).join();
    if (e.clearKey !== key) Object.assign(e, { clearKey: key, clearCount: 0 });
    if (e.clearCount >= CLEAR_SEARCHES) return false; // 同じ目標では、何度も探さない(1 回が重いので)
    e.clearCount++;
    const aim = this._aim(vrm, active, e);
    const hm = vrm.humanoid;
    const side = IK_CHAINS[chain].side;
    const hips = hm.getNormalizedBoneNode("hips");
    const arm = ["UpperArm", "LowerArm", "Hand"].map((n) =>
      hm.getNormalizedBoneNode(`${side}${n}`)
    );
    if (!hips || arm.some((n) => !n)) return false;
    const pos = (n) => n.getWorldPosition(new THREE.Vector3());
    const armLength = this._armReach(pos, arm, e.part);
    const obstacles = this._callbacks.getObstacles?.(vrm);
    const here = pos(hips);
    const floor = vrm.scene.position.y;
    const top = Math.max(0.5, here.y - floor) * 2;
    const spots = [];
    for (const k of STANCE_SHRINK) {
      for (let a = 0; a < Math.PI * 2 - 1e-6; a += STANCE_STEP) {
        const x = aim.x + Math.cos(a) * armLength * k;
        const z = aim.z + Math.sin(a) * armLength * k;
        if (!this._stanceFree(obstacles, x, z, floor, top)) continue;
        spots.push({ x, z, d: Math.hypot(x - here.x, z - here.z) });
      }
    }
    spots.sort((p, q) => p.d - q.d);
    // 試す前の状態(元に戻すため)
    const names = Object.keys(hm.humanBones ?? {});
    const nodes = names.map((n) => hm.getNormalizedBoneNode(n)).filter(Boolean);
    const saved = {
      q: nodes.map((n) => n.quaternion.clone()),
      hp: hips.position.clone(),
      p: vrm.scene.position.clone(),
      r: vrm.scene.quaternion.clone(),
      results,
    };
    const restore = () => {
      nodes.forEach((n, i) => n.quaternion.copy(saved.q[i]));
      hips.position.copy(saved.hp);
      vrm.scene.position.copy(saved.p);
      vrm.scene.quaternion.copy(saved.r);
      vrm.scene.updateMatrixWorld(true);
    };
    let best = null;
    for (const spot of spots.slice(0, CLEAR_TRIES)) {
      restore();
      if (!this._standAt(vrm, spot, aim)) continue;
      vrm.scene.updateMatrixWorld(true);
      for (const [, en] of active) this._followAnchor(en);
      const r = solveChains(vrm, goals, bodySurface);
      if (!r) continue;
      const err = Math.max(...r.map((x) => x.posErr));
      const depth = Math.max(...r.map((x) => x.depth), bodyDepth());
      const score = err + depth * 2;
      if (!best || score < best.score) {
        best = { score, spot };
      }
      if (err <= WALK_TRIGGER && depth < BLOCK_DEPTH) return true; // 良い位置が見つかった
    }
    // どれも良くならなければ、いちばんよかった位置(元より良ければ)か、元の位置
    restore();
    const base = Math.max(...results.map((x) => x.posErr)) +
      Math.max(...results.map((x) => x.depth), bodyDepth()) * 2;
    if (best && best.score < base - 1e-3) {
      this._standAt(vrm, best.spot, aim);
      vrm.scene.updateMatrixWorld(true);
      for (const [, en] of active) this._followAnchor(en);
      solveChains(vrm, goals, bodySurface);
      return true;
    }
    return false;
  }

  /** プロジェクト保存用 */
  serialize(vrm) {
    const chains = this._chains(vrm);
    if (!chains) return null;
    const out = {};
    for (const [chain, e] of Object.entries(chains)) {
      out[chain] = {
        position: e.target.toArray(),
        normal: e.normal?.toArray() ?? null,
        fingerBase: e.fingerBase?.toArray() ?? null,
        roll: e.roll,
        manualRoll: e.manualRoll,
        part: e.part,
        fingers: e.fingers,
        armOnly: !!e.armOnly,
        anchor: e.anchor
          ? {
            bone: e.anchor.name,
            trunk: e.anchor.trunk,
            inv: e.anchor.inv.toArray(),
            p0: e.anchor.p0.toArray(),
            n0: e.anchor.n0?.toArray() ?? null,
            b0: e.anchor.b0?.toArray() ?? null,
          }
          : null,
        enabled: e.enabled,
      };
    }
    return Object.keys(out).length ? out : null;
  }

  restore(vrm, data) {
    this.clear(vrm);
    for (const [chain, e] of Object.entries(data ?? {})) {
      if (!IK_CHAINS[chain] || !Array.isArray(e?.position)) continue;
      this.setTarget(
        vrm,
        chain,
        new THREE.Vector3().fromArray(e.position),
        Array.isArray(e.normal)
          ? new THREE.Vector3().fromArray(e.normal)
          : null,
        {
          roll: e.roll ?? 0,
          manualRoll: !!e.manualRoll,
          part: e.part,
          fingers: e.fingers,
          armOnly: !!e.armOnly,
          fingerBase: Array.isArray(e.fingerBase)
            ? new THREE.Vector3().fromArray(e.fingerBase)
            : null,
        },
      );
      const a = e.anchor;
      const node = a && vrm.humanoid.getNormalizedBoneNode(a.bone);
      if (node && Array.isArray(a.inv) && Array.isArray(a.p0)) {
        this._chains(vrm)[chain].anchor = {
          name: a.bone,
          node,
          trunk: !!a.trunk,
          inv: new THREE.Matrix4().fromArray(a.inv),
          p0: new THREE.Vector3().fromArray(a.p0),
          n0: Array.isArray(a.n0) ? new THREE.Vector3().fromArray(a.n0) : null,
          b0: Array.isArray(a.b0) ? new THREE.Vector3().fromArray(a.b0) : null,
        };
      }
      if (e.enabled === false) this.setEnabled(vrm, chain, false);
    }
  }
}
