/**
 * 符号选择器数据：按「在公式里的语法角色」分类（不是按学科）。
 * 同一符号允许出现在多组（如 Δ、⊕）——快速输入本就不该让人记归属。
 * keys 收中文名 / LaTeX 命令 / 英文别名，供搜索用。
 */

export interface SymbolItem {
  /** 要插入的字符 */
  ch: string;
  /** 悬停提示里的中文名 */
  label: string;
  /** 搜索关键词（LaTeX 命令 / 英文 / 别名） */
  keys: string[];
}

export interface SymbolGroup {
  id: string;
  title: string;
  items: SymbolItem[];
}

const s = (ch: string, label: string, ...keys: string[]): SymbolItem => ({ ch, label, keys });

export const SYMBOL_GROUPS: SymbolGroup[] = [
  {
    id: "greek",
    title: "希腊字母",
    items: [
      s("α", "阿尔法", "alpha"), s("β", "贝塔", "beta"), s("γ", "伽马", "gamma"),
      s("δ", "德尔塔", "delta"), s("ε", "艾普西龙", "epsilon"), s("ζ", "泽塔", "zeta"),
      s("η", "伊塔", "eta"), s("θ", "西塔", "theta"), s("ι", "约塔", "iota"),
      s("κ", "卡帕", "kappa"), s("λ", "兰姆达", "lambda"), s("μ", "缪", "mu"),
      s("ν", "纽", "nu"), s("ξ", "克西", "xi"), s("ο", "欧米克龙", "omicron"),
      s("π", "派", "pi"), s("ρ", "柔", "rho"), s("σ", "西格玛", "sigma"),
      s("τ", "陶", "tau"), s("υ", "宇普西龙", "upsilon"), s("φ", "斐", "phi"),
      s("χ", "卡", "chi"), s("ψ", "普西", "psi"), s("ω", "欧米伽", "omega"),
      s("Γ", "大写伽马", "Gamma"), s("Δ", "大写德尔塔", "Delta"), s("Θ", "大写西塔", "Theta"),
      s("Λ", "大写兰姆达", "Lambda"), s("Ξ", "大写克西", "Xi"), s("Π", "大写派", "Pi"),
      s("Σ", "大写西格玛", "Sigma"), s("Φ", "大写斐", "Phi"), s("Ψ", "大写普西", "Psi"),
      s("Ω", "大写欧米伽", "Omega"), s("ϑ", "变体西塔", "vartheta"), s("ϕ", "变体斐", "varphi"),
      s("ϵ", "变体艾普西龙", "epsilon"),
    ],
  },
  {
    id: "operators",
    title: "运算与关系",
    items: [
      s("+", "加"), s("−", "减", "minus"), s("×", "乘", "times"), s("÷", "除", "div"),
      s("±", "正负", "pm"), s("∓", "负正", "mp"), s("∕", "斜线除"), s("√", "平方根", "sqrt"),
      s("∛", "立方根", "cbrt"), s("∜", "四次根"), s("∞", "无穷", "infty"), s("∝", "正比", "propto"),
      s("≈", "约等于", "approx"), s("≃", "渐近等于", "simeq"), s("≅", "同构", "cong"),
      s("≠", "不等于", "ne"), s("≡", "恒等于", "equiv"), s("≤", "小于等于", "le"),
      s("≥", "大于等于", "ge"), s("≪", "远小于", "ll"), s("≫", "远大于", "gg"),
      s("≢", "不恒等"), s("∼", "相似", "sim"), s("∣", "整除", "mid"),
    ],
  },
  {
    id: "sets-logic",
    title: "集合与逻辑",
    items: [
      s("∈", "属于", "in"), s("∉", "不属于", "notin"), s("∋", "包含", "ni"),
      s("⊂", "真子集", "subset"), s("⊃", "超集", "supset"), s("⊆", "子集", "subseteq"),
      s("⊇", "超集含等", "supseteq"), s("⊄", "非子集"), s("∪", "并集", "cup"),
      s("∩", "交集", "cap"), s("∅", "空集", "emptyset"), s("∖", "差集", "setminus"),
      s("∧", "与", "land"), s("∨", "或", "lor"), s("¬", "非", "neg"),
      s("⊕", "异或", "oplus"), s("∀", "任意", "forall"), s("∃", "存在", "exists"),
      s("∄", "不存在"), s("∴", "所以", "therefore"), s("∵", "因为", "because"),
      s("⊢", "推出", "vdash"), s("⊨", "满足", "models"), s("⊤", "真", "top"), s("⊥", "假/垂直", "bot"),
    ],
  },
  {
    id: "calculus",
    title: "微积分与分析",
    items: [
      s("∂", "偏导", "partial"), s("∇", "梯度", "nabla"), s("∫", "积分", "int"),
      s("∬", "二重积分", "iint"), s("∭", "三重积分", "iiint"), s("∮", "环路积分", "oint"),
      s("∯", "曲面积分"), s("∰", "体积分"), s("∑", "求和", "sum"), s("∏", "求积", "prod"),
      s("∘", "复合", "circ"), s("′", "一撇", "prime"), s("″", "双撇"),
      s("‴", "三撇"), s("°", "度", "deg"), s("∆", "增量", "increment"),
    ],
  },
  {
    id: "arrows",
    title: "箭头与映射",
    items: [
      s("←", "左箭头", "leftarrow"), s("→", "右箭头", "rightarrow"), s("↑", "上箭头", "uparrow"),
      s("↓", "下箭头", "downarrow"), s("↔", "左右箭头", "leftrightarrow"), s("↕", "上下箭头"),
      s("⇐", "推出箭头", "Leftarrow"), s("⇒", "蕴含箭头", "Rightarrow"), s("⇔", "等价箭头", "Leftrightarrow"),
      s("↦", "映射到", "mapsto"), s("↪", "钩右箭头", "hookrightarrow"), s("↩", "钩左箭头"),
      s("⟶", "长右箭头", "longrightarrow"), s("⟵", "长左箭头"), s("⟹", "长蕴含"),
      s("⟸", "长推出"), s("⟺", "长等价"), s("↖", "左上"), s("↗", "右上"),
      s("↘", "右下"), s("↙", "左下"),
    ],
  },
  {
    id: "linear",
    title: "线性代数与数系",
    items: [
      s("ℝ", "实数集", "R mathbb"), s("ℂ", "复数集", "C mathbb"), s("ℕ", "自然数集", "N mathbb"),
      s("ℤ", "整数集", "Z mathbb"), s("ℚ", "有理数集", "Q mathbb"), s("ℍ", "四元数", "H mathbb"),
      s("𝔸", "代数数"), s("⊗", "张量积", "otimes"), s("⊙", "圈点", "odot"),
      s("†", "共轭转置/匕首", "dagger"), s("‖", "范数", "Vert"), s("⟨", "左尖括号", "langle"),
      s("⟩", "右尖括号", "rangle"), s("⋮", "垂直省略", "vdots"), s("⋯", "居中省略", "cdots"),
      s("⋱", "对角省略", "ddots"), s("⋰", "反对角省略"),
    ],
  },
  {
    id: "geometry",
    title: "几何与拓扑",
    items: [
      s("∠", "角", "angle"), s("∟", "直角"), s("⊥", "垂直", "perp"), s("∥", "平行", "parallel"),
      s("△", "三角形", "triangle"), s("▭", "矩形"), s("□", "方形", "square"),
      s("○", "圆", "circle"), s("◇", "菱形"), s("⊙", "圆心"), s("⌒", "弧", "frown"),
      s("≅", "全等", "cong"), s("≃", "相似", "simeq"), s("∞", "无限"),
    ],
  },
  {
    id: "scripts",
    title: "上下标与修饰",
    items: [
      s("⁰", "上标 0"), s("¹", "上标 1"), s("²", "平方", "sup2"), s("³", "立方", "sup3"),
      s("⁴", "上标 4"), s("⁵", "上标 5"), s("⁶", "上标 6"), s("⁷", "上标 7"),
      s("⁸", "上标 8"), s("⁹", "上标 9"), s("⁺", "上标加"), s("⁻", "上标减"),
      s("⁼", "上标等"), s("⁽", "上标左括号"), s("⁾", "上标右括号"), s("ⁿ", "上标 n"),
      s("ⁱ", "上标 i"), s("₀", "下标 0"), s("₁", "下标 1"), s("₂", "下标 2"),
      s("₃", "下标 3"), s("₄", "下标 4"), s("₅", "下标 5"), s("₆", "下标 6"),
      s("₇", "下标 7"), s("₈", "下标 8"), s("₉", "下标 9"), s("₊", "下标加"),
      s("₋", "下标减"), s("₌", "下标等"), s("₍", "下标左括号"), s("₎", "下标右括号"),
      s("ₐ", "下标 a"), s("ₑ", "下标 e"), s("ₒ", "下标 o"), s("ₓ", "下标 x"),
      s("ₕ", "下标 h"), s("ₖ", "下标 k"), s("ₗ", "下标 l"), s("ₘ", "下标 m"),
      s("ₙ", "下标 n"), s("ₚ", "下标 p"), s("ₛ", "下标 s"), s("ₜ", "下标 t"),
    ],
  },
  {
    id: "chem",
    title: "化学与分子",
    items: [
      s("⇌", "化学平衡", "equilibrium"), s("⇄", "可逆反应"), s("⟶", "反应箭头", "longrightarrow"),
      s("↑", "气体逸出"), s("↓", "沉淀"), s("·", "结晶水/点"), s("Δ", "加热", "Delta"),
      s("°", "度", "deg"), s("⁺", "正电荷"), s("⁻", "负电荷"), s("⊕", "正"), s("⊖", "负"),
    ],
  },
  {
    id: "units",
    title: "单位与常量",
    items: [
      s("°", "度", "deg"), s("′", "角分"), s("″", "角秒"), s("‰", "千分号", "permil"),
      s("‱", "万分号"), s("℃", "摄氏度"), s("℉", "华氏度"), s("K", "开尔文"),
      s("Å", "埃", "angstrom"), s("µ", "微", "micro"), s("Ω", "欧姆", "Omega"),
      s("ℏ", "约化普朗克常数", "hbar"), s("ℎ", "普朗克常数", "planck"), s("ℯ", "自然底 e"),
      s("ℵ", "阿列夫数", "aleph"),
    ],
  },
  {
    id: "punct",
    title: "括号与标点",
    items: [
      s("⟨", "左尖括号", "langle"), s("⟩", "右尖括号", "rangle"), s("⌈", "左取整", "lceil"),
      s("⌉", "右取整", "rceil"), s("⌊", "左取整下", "lfloor"), s("⌋", "右取整下", "rfloor"),
      s("「", "左引号"), s("」", "右引号"), s("『", "左双引号"), s("』", "右双引号"),
      s("《", "左书名号"), s("》", "右书名号"), s("〈", "左尖书名号"), s("〉", "右尖书名号"),
      s("【", "左方头括号"), s("】", "右方头括号"), s("〔", "左六角括号"), s("〕", "右六角括号"),
      s("“", "左双引号"), s("”", "右双引号"), s("‘", "左单引号"), s("’", "右单引号"),
      s("«", "左法引号"), s("»", "右法引号"), s("…", "省略号", "ldots"),
      s("—", "长破折号", "emdash"), s("–", "短破折号", "endash"),
    ],
  },
];

/** 搜索：匹配字符本身 / 中文名 / 关键词（忽略大小写与反斜杠） */
export function searchSymbols(q: string, limit = 120): SymbolItem[] {
  const needle = q.trim().toLowerCase().replace(/^\\+/, "");
  if (!needle) return [];
  const out: SymbolItem[] = [];
  const seen = new Set<string>();
  for (const g of SYMBOL_GROUPS) {
    for (const it of g.items) {
      if (seen.has(it.ch)) continue;
      const hit =
        it.ch.toLowerCase() === needle ||
        it.label.toLowerCase().includes(needle) ||
        it.keys.some((k) => k.toLowerCase().includes(needle));
      if (hit) {
        seen.add(it.ch);
        out.push(it);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}
