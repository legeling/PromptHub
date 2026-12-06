import {
  MARKET_DEFAULTS,
  type PromptStoreAuthor,
  type PromptStoreEntryDetail,
  type PromptStoreMediaExample,
  type PromptStoreVariable,
} from "@prompthub/shared/types";

import {
  buildDeterministicSeedPng,
  type SeedImagePalette,
} from "./prompt-store-seed-media";

const CURATED_AUTHOR: PromptStoreAuthor = {
  name: "PromptHub Curated",
  url: "https://github.com/PromptHub-App/prompthub-registry",
};
const DEFAULT_LICENSE = "CC-BY-4.0";
const DEFAULT_VERSION = "1.0.0";
const MIME_TYPE_PNG = "image/png";

interface VisualSeedInput {
  id: string;
  promptType: "image" | "video";
  titleZh: string;
  titleEn: string;
  descriptionZh: string;
  descriptionEn: string;
  tags: string[];
  recommendedModels: string[];
  aspectRatio: string;
  cameraMotion?: string;
  durationSec?: number;
  systemPromptZh: string;
  systemPromptEn: string;
  userPromptZh: string;
  userPromptEn: string;
  variables: PromptStoreVariable[];
  palette: SeedImagePalette;
  caption: string;
}

/**
 * 构造视觉（生图/生视频）种子条目，并同步生成带精确 SHA-256 的有效 PNG 封面与样例图。
 *
 * @param input - 视觉种子配置与色彩参数
 * @returns 完整的 `PromptStoreEntryDetail` 多模态条目
 */
function buildVisualSeed(input: VisualSeedInput): PromptStoreEntryDetail {
  const coverAsset = buildDeterministicSeedPng(
    `${input.id}:cover`,
    input.palette,
    input.aspectRatio,
  );
  const examplePalette: SeedImagePalette = {
    startRgb: input.palette.endRgb,
    endRgb: input.palette.startRgb,
    accentRgb: input.palette.accentRgb,
  };
  const exampleAsset = buildDeterministicSeedPng(
    `${input.id}:example`,
    examplePalette,
    input.aspectRatio,
  );

  const coverPath = `prompts/${input.id}/media/cover.png`;
  const examplePath = `prompts/${input.id}/media/example-01.png`;

  const example: PromptStoreMediaExample = {
    kind: "image",
    path: examplePath,
    sha256: exampleAsset.sha256,
    caption: input.caption,
    mimeType: MIME_TYPE_PNG,
    dataUri: exampleAsset.dataUri,
  };

  if (input.durationSec !== undefined) {
    example.durationSec = input.durationSec;
  }

  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: input.id,
    version: DEFAULT_VERSION,
    promptType: input.promptType,
    title: {
      zh: input.titleZh,
      en: input.titleEn,
    },
    description: {
      zh: input.descriptionZh,
      en: input.descriptionEn,
    },
    tags: input.tags,
    variableCount: input.variables.length,
    recommendedModels: input.recommendedModels,
    aspectRatio: input.aspectRatio,
    cameraMotion: input.cameraMotion,
    durationSec: input.durationSec,
    coverUrl: coverAsset.dataUri,
    coverSha256: coverAsset.sha256,
    author: CURATED_AUTHOR,
    license: DEFAULT_LICENSE,
    trust: "curated",
    systemPrompt: {
      zh: input.systemPromptZh,
      en: input.systemPromptEn,
    },
    userPrompt: {
      zh: input.userPromptZh,
      en: input.userPromptEn,
    },
    variables: input.variables,
    media: {
      cover: coverPath,
      coverSha256: coverAsset.sha256,
      coverDataUri: coverAsset.dataUri,
      examples: [example],
    },
    safetyWarnings: [],
  };
}

/**
 * 内置 12 条精选生图（image）Prompt 种子，全部附带真实 PNG 预览与精确 SHA-256。
 */
export const IMAGE_PROMPT_STORE_SEEDS: PromptStoreEntryDetail[] = [
  buildVisualSeed({
    id: "editorial-product-studio",
    promptType: "image",
    titleZh: "极简棚拍产品静物",
    titleEn: "Minimalist Editorial Product Studio",
    descriptionZh: "高级杂志风静物棚拍，突出材质纹理、柔和侧逆光与干净留白构图。",
    descriptionEn:
      "Magazine-grade studio still life emphasizing tactile materials, soft rim lighting, and clean negative space.",
    tags: ["image", "product", "photography"],
    recommendedModels: ["Flux 1.1 Pro", "Midjourney v6.1", "GPT-Image-1"],
    aspectRatio: "4:5",
    systemPromptZh: "生成商业静物摄影提示词，严格控制布光方向、焦段与材质细节。",
    systemPromptEn:
      "Craft commercial still-life photography prompts with disciplined lighting, focal length, and surface fidelity.",
    userPromptZh:
      "商业杂志棚拍静物摄影：{{product}} 置于 {{surface}} 表面，柔和柔光箱侧逆光勾勒轮廓，背景为 {{backdropColor}} 无缝渐变纸，85mm 定焦微距镜头，f/4 景深，超高材质解析度，无文字水印。",
    userPromptEn:
      "Editorial studio product photography of {{product}} resting on {{surface}}, soft diffused key light with subtle rim highlight, seamless {{backdropColor}} backdrop, 85mm macro lens, f/4, crisp tactile texture, no text.",
    variables: [
      {
        name: "product",
        defaultValue: "磨砂阳极氧化铝无线降噪耳机",
        description: "主体产品名称与材质",
        type: "text",
        required: true,
      },
      {
        name: "surface",
        defaultValue: "浅米色洞石台面",
        description: "承托材质表面",
        type: "text",
        required: true,
      },
      {
        name: "backdropColor",
        defaultValue: "暖灰米白",
        description: "背景色系",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [228, 221, 212],
      endRgb: [164, 152, 139],
      accentRgb: [245, 238, 226],
    },
    caption: "4:5 极简静物棚拍样例预览",
  }),
  buildVisualSeed({
    id: "isometric-saas-architecture",
    promptType: "image",
    titleZh: "等距 3D SaaS 架构插画",
    titleEn: "Isometric 3D SaaS Diagram",
    descriptionZh: "适合产品官网与技术文档的等距微缩 3D 云架构插画，清晰展示数据流。",
    descriptionEn:
      "Clean isometric 3D diorama illustrating cloud microservices and data pipelines for landing pages.",
    tags: ["image", "3d", "saas", "illustration"],
    recommendedModels: ["GPT-Image-1", "Flux 1.1 Pro", "Ideogram 3"],
    aspectRatio: "16:9",
    systemPromptZh: "保持等距视角、柔和全局光照与统一科技配色，避免杂乱噪点。",
    systemPromptEn:
      "Keep strict isometric projection, soft global illumination, and a cohesive tech color palette.",
    userPromptZh:
      "精致的等距 3D 扁平微缩插画，展示 {{systemTheme}} 平台架构：半透明玻璃服务器节点、发光数据光纤与悬浮看板卡片，主色调为 {{brandColor}} 与纯白柔和背景，Blender Cycles 柔和阴影渲染，无可读乱码文字。",
    userPromptEn:
      "Clean isometric 3D diorama of a {{systemTheme}} architecture featuring frosted glass server blocks, glowing data pipelines, and floating dashboard cards, {{brandColor}} accents on soft off-white background, Blender Cycles studio lighting, no garbled text.",
    variables: [
      {
        name: "systemTheme",
        defaultValue: "全球边缘缓存与 AI 提示词工作台",
        description: "系统架构主题",
        type: "text",
        required: true,
      },
      {
        name: "brandColor",
        defaultValue: "钴蓝与青绿",
        description: "品牌强调色",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [37, 99, 235],
      endRgb: [14, 165, 233],
      accentRgb: [186, 230, 253],
    },
    caption: "16:9 等距 3D 架构插画样例预览",
  }),
  buildVisualSeed({
    id: "cinematic-cyber-rain-alley",
    promptType: "image",
    titleZh: "赛博雨夜胶片街景",
    titleEn: "Cinematic Neon Rain Alley",
    descriptionZh: "21:9 电影宽银幕雨夜霓虹街巷，强调湿润柏油倒影、变形镜头炫光与冷暖反差。",
    descriptionEn:
      "21:9 anamorphic rainy night alley with wet asphalt reflections, neon contrast, and film grain.",
    tags: ["image", "cinematic", "cyberpunk"],
    recommendedModels: ["Midjourney v6.1", "Flux 1.1 Pro"],
    aspectRatio: "21:9",
    systemPromptZh: "以电影摄影师口吻描述景别、镜头畸变、雨雾体积光与胶片颗粒。",
    systemPromptEn:
      "Write like a cinematographer specifying anamorphic lens traits, volumetric mist, and film stock color grading.",
    userPromptZh:
      "21:9 电影宽银幕定格画面：深夜细雨中的 {{cityStyle}} 窄巷，撑伞行人背影位于三分线，湿滑路面反射 {{neonPalette}} 霓虹招牌，变形宽银幕镜头，蓝色水平拉丝炫光，Kodak Vision3 500T 胶片质感，大气雾感。",
    userPromptEn:
      "21:9 anamorphic cinema still of a rainy {{cityStyle}} alley at midnight, lone umbrella silhouette on rule-of-thirds, wet asphalt reflecting {{neonPalette}} neon signage, subtle horizontal lens flare, Kodak Vision3 500T grain, atmospheric mist.",
    variables: [
      {
        name: "cityStyle",
        defaultValue: "东京新宿与香港九龙融合风格",
        description: "城市建筑风貌",
        type: "text",
        required: true,
      },
      {
        name: "neonPalette",
        defaultValue: "青蓝与琥珀橙",
        description: "霓虹冷暖配色",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [15, 23, 42],
      endRgb: [8, 145, 178],
      accentRgb: [249, 115, 22],
    },
    caption: "21:9 电影感雨夜街景样例预览",
  }),
  buildVisualSeed({
    id: "japanese-wabi-sabi-interior",
    promptType: "image",
    titleZh: "日式侘寂自然光室内",
    titleEn: "Japanese Wabi-Sabi Interior",
    descriptionZh: "微水泥墙面、原木家具与斜射午后日光交织的建筑摄影美学。",
    descriptionEn:
      "Architectural interior photography blending limewash walls, warm cedar timber, and slanting afternoon sun.",
    tags: ["image", "interior", "architecture"],
    recommendedModels: ["Midjourney v6.1", "Flux 1.1 Pro", "Seedream 3"],
    aspectRatio: "3:2",
    systemPromptZh: "使用建筑摄影语言，确保水平透视工整、自然光影真实克制。",
    systemPromptEn:
      "Use architectural photography framing with straightened verticals and natural daylight falloff.",
    userPromptZh:
      "建筑杂志室内摄影：极简日式侘寂风 {{roomType}}，手工微水泥肌理墙面，低矮原木家具与粗陶花器，午后斜阳穿过障子窗格投下柔和几何光影，35mm 移轴镜头，自然真实色调，宁静克制氛围。",
    userPromptEn:
      "Architectural photography of a serene Japanese wabi-sabi {{roomType}}, textured limewash walls, low natural oak furniture, handmade ceramic vessel, slanting afternoon sunlight casting soft shoji shadows, 35mm tilt-shift lens, organic warm tones.",
    variables: [
      {
        name: "roomType",
        defaultValue: "茶室与阅读起居厅",
        description: "室内空间类型",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [214, 199, 178],
      endRgb: [138, 118, 96],
      accentRgb: [242, 232, 213],
    },
    caption: "3:2 日式侘寂建筑室内样例预览",
  }),
  buildVisualSeed({
    id: "botanical-macro-editorial",
    promptType: "image",
    titleZh: "微距植物水珠摄影",
    titleEn: "Botanical Macro Waterdrop",
    descriptionZh: "100mm 微距自然摄影，细腻刻画叶片脉络与晶莹水珠折射光斑。",
    descriptionEn:
      "100mm macro botanical photography highlighting delicate leaf veins and crystalline dew refractions.",
    tags: ["image", "nature", "macro", "photography"],
    recommendedModels: ["Flux 1.1 Pro", "Midjourney v6.1"],
    aspectRatio: "4:5",
    systemPromptZh: "突出微距景深层次、背光半透明叶脉与自然露珠折射效果。",
    systemPromptEn:
      "Highlight ultra-shallow macro depth of field, translucent backlit foliage, and crisp dew refraction.",
    userPromptZh:
      "极致微距自然摄影：清晨薄雾中挂满露珠的 {{plant}}，100mm f/2.8 微距镜头，柔和逆光穿透半透明叶脉，背景化作奶油般柔焦深翠绿光斑，National Geographic 自然摄影质感。",
    userPromptEn:
      "Ultra-detailed botanical macro photograph of {{plant}} covered in morning dew droplets, 100mm f/2.8 macro lens, soft golden backlight illuminating translucent leaf veins, creamy emerald bokeh background.",
    variables: [
      {
        name: "plant",
        defaultValue: "卷曲的翠绿蕨类嫩芽",
        description: "拍摄植物主体",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [20, 83, 45],
      endRgb: [34, 197, 94],
      accentRgb: [187, 247, 208],
    },
    caption: "4:5 微距植物露珠样例预览",
  }),
  buildVisualSeed({
    id: "swiss-bauhaus-event-poster",
    promptType: "image",
    titleZh: "瑞士网格包豪斯海报",
    titleEn: "Swiss Bauhaus Typography Poster",
    descriptionZh: "高辨识度瑞士国际主义网格与包豪斯几何色块海报，支持精准嵌入英文标题。",
    descriptionEn:
      "Bold Swiss International grid and Bauhaus geometric poster layout with crisp typographic hierarchy.",
    tags: ["image", "poster", "graphic-design"],
    recommendedModels: ["Ideogram 3", "GPT-Image-1", "Recraft V3"],
    aspectRatio: "2:3",
    systemPromptZh: "强调整齐网格、大胆几何图形、留白比例与清晰印刷纸张纹理。",
    systemPromptEn:
      "Emphasize strict Swiss grid alignment, bold primary geometric shapes, and subtle archival paper grain.",
    userPromptZh:
      "瑞士国际主义与包豪斯风格平面海报，居中粗体无衬线标题 \"{{headline}}\"，副标题 \"{{subtitle}}\"，红黑米白三色几何圆弧与对角网格构成视觉焦点，细腻丝网印刷肌理，构图利落现代。",
    userPromptEn:
      "Swiss International and Bauhaus graphic design poster featuring bold grotesque typography reading \"{{headline}}\" and subtitle \"{{subtitle}}\", vermilion red, charcoal black, and warm ivory geometric arcs on an asymmetric grid, subtle screenprint texture.",
    variables: [
      {
        name: "headline",
        defaultValue: "DESIGN SYSTEMS 2026",
        description: "海报主标题",
        type: "text",
        required: true,
      },
      {
        name: "subtitle",
        defaultValue: "ZURICH EXHIBITION · OCT 14",
        description: "海报副标题",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [239, 68, 68],
      endRgb: [30, 41, 59],
      accentRgb: [250, 245, 235],
    },
    caption: "2:3 瑞士包豪斯平面海报样例预览",
  }),
  buildVisualSeed({
    id: "claymorphism-app-icon-pack",
    promptType: "image",
    titleZh: "3D 粘土质感应用图标",
    titleEn: "3D Claymorphism App Icon",
    descriptionZh: "圆润柔和的 3D 哑光粘土应用图标，适合桌面软件、移动端与专题页配图。",
    descriptionEn:
      "Soft tactile 3D matte clay app icon on a clean squircle base for desktop and mobile branding.",
    tags: ["image", "icon", "3d", "ui"],
    recommendedModels: ["GPT-Image-1", "Recraft V3", "Flux 1.1 Pro"],
    aspectRatio: "1:1",
    systemPromptZh: "保持居中正方形构图、圆润倒角、低饱和哑光材质与柔和环境光遮蔽。",
    systemPromptEn:
      "Keep centered square icon framing, rounded squircle silhouette, matte clay shading, and soft ambient occlusion.",
    userPromptZh:
      "精致的 3D 粘土风应用图标设计：主体为 {{iconSubject}}，圆润光滑的哑光树脂与软陶质感，柔和 {{colorTheme}} 渐变圆角方底座，居中对称构图，棚拍柔光，干净纯白背景，C4D Octane 渲染风格。",
    userPromptEn:
      "Playful 3D claymorphism app icon centered on a rounded squircle tile, depicting {{iconSubject}}, smooth matte clay texture, soft {{colorTheme}} pastel gradient, gentle ambient occlusion, studio softbox lighting, pure clean background.",
    variables: [
      {
        name: "iconSubject",
        defaultValue: "发光魔法笔记本与闪电徽章",
        description: "图标核心图形元素",
        type: "text",
        required: true,
      },
      {
        name: "colorTheme",
        defaultValue: "薰衣草紫与珊瑚橙",
        description: "图标配色方案",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [139, 92, 246],
      endRgb: [251, 146, 60],
      accentRgb: [243, 232, 255],
    },
    caption: "1:1 3D 粘土应用图标样例预览",
  }),
  buildVisualSeed({
    id: "watercolor-storybook-landscape",
    promptType: "image",
    titleZh: "绘本水彩奇幻风景",
    titleEn: "Watercolor Storybook Landscape",
    descriptionZh: "温暖治愈的手绘水彩绘本插画，带冷压水彩纸肌理与细腻钢笔淡彩线稿。",
    descriptionEn:
      "Whimsical hand-painted watercolor storybook scenery with cold-press paper texture and fine ink linework.",
    tags: ["image", "illustration", "watercolor"],
    recommendedModels: ["Midjourney v6.1", "Niji 6", "GPT-Image-1"],
    aspectRatio: "16:9",
    systemPromptZh: "呈现自然晕染边界、留白透气感与温暖童话光影。",
    systemPromptEn:
      "Emphasize translucent pigment washes, breathing paper highlights, and warm storybook atmosphere.",
    userPromptZh:
      "吉卜力与欧洲绘本风格水彩风景插画：{{scene}}，柔和晨雾与金色阳光洒落山谷，细腻钢笔淡彩勾线，300g 冷压粗纹水彩纸肌理，通透颜料晕染，温暖治愈。",
    userPromptEn:
      "Whimsical storybook watercolor illustration of {{scene}}, golden morning sunlight drifting across soft mist, delicate ink linework, translucent pigment washes on textured cold-press watercolor paper, warm nostalgic atmosphere.",
    variables: [
      {
        name: "scene",
        defaultValue: "悬崖边冒着炊烟的红瓦风车面包房与海湾小火车",
        description: "画面故事场景",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [96, 165, 250],
      endRgb: [251, 191, 36],
      accentRgb: [254, 243, 199],
    },
    caption: "16:9 绘本水彩风景样例预览",
  }),
  buildVisualSeed({
    id: "monochrome-street-leica",
    promptType: "image",
    titleZh: "黑白徕卡纪实街拍",
    titleEn: "Monochrome Leica Street Portrait",
    descriptionZh: "高反差黑白胶片纪实街拍，捕捉决定性瞬间、自然光柱与丰富灰度层次。",
    descriptionEn:
      "High-contrast monochrome documentary street photography capturing decisive moments with rich silver-halide tones.",
    tags: ["image", "photography", "monochrome"],
    recommendedModels: ["Flux 1.1 Pro", "Midjourney v6.1"],
    aspectRatio: "3:2",
    systemPromptZh: "遵循纪实摄影美学，强调自然抓拍感与明暗对比，拒绝过度磨皮摆拍。",
    systemPromptEn:
      "Preserve authentic candid documentary energy, crisp shadow-highlight separation, and natural film grain.",
    userPromptZh:
      "黑白纪实街拍：{{subject}} 穿过斜射建筑光柱的决定性瞬间，Leica M11 Monochrom 搭配 35mm Summilux 镜头，Ilford HP5 400 胶片颗粒，深邃阴影与通透高光，人文叙事张力。",
    userPromptEn:
      "Candid black-and-white street photograph capturing {{subject}} stepping through a dramatic shaft of urban sunlight, shot on Leica M11 Monochrom with 35mm Summilux lens, Ilford HP5 400 grain, deep shadows and silver highlights.",
    variables: [
      {
        name: "subject",
        defaultValue: "抱着旧书穿过老车站拱廊的旅人",
        description: "纪实人物与动作",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [24, 24, 27],
      endRgb: [113, 113, 122],
      accentRgb: [228, 228, 231],
    },
    caption: "3:2 黑白徕卡纪实街拍样例预览",
  }),
  buildVisualSeed({
    id: "gourmet-food-overhead-shot",
    promptType: "image",
    titleZh: "顶拍精致料理商业摄影",
    titleEn: "Gourmet Overhead Food Styling",
    descriptionZh: "90 度俯拍美食静物，强调鲜活光泽、自然餐具陈列与诱人热气氛围。",
    descriptionEn:
      "90-degree flat-lay culinary photography with appetizing highlights, artisan ceramics, and fresh garnish styling.",
    tags: ["image", "food", "photography"],
    recommendedModels: ["Flux 1.1 Pro", "GPT-Image-1", "Seedream 3"],
    aspectRatio: "1:1",
    systemPromptZh: "还原食物新鲜质感与自然窗光高光，构图饱满但层次分明。",
    systemPromptEn:
      "Render authentic culinary textures, fresh sheen, and natural window sidelight with balanced flat-lay composition.",
    userPromptZh:
      "米其林杂志 90 度垂直顶拍美食摄影：手工粗陶盘盛放 {{dish}}，搭配亚麻餐巾、黄铜餐具与新鲜香料点缀，深色胡桃木桌面，柔和自然侧窗光凸显酱汁光泽与纹理，色彩浓郁诱人。",
    userPromptEn:
      "90-degree overhead editorial food photography of {{dish}} plated on handmade stoneware, styled with natural linen napkin, brushed brass cutlery, and fresh herbs on dark walnut wood, soft directional window light accentuating appetizing gloss.",
    variables: [
      {
        name: "dish",
        defaultValue: "炙烤和牛温泉蛋松露拌饭",
        description: "菜品名称与配料",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [120, 53, 15],
      endRgb: [217, 119, 6],
      accentRgb: [254, 215, 170],
    },
    caption: "1:1 顶拍精致料理样例预览",
  }),
  buildVisualSeed({
    id: "scifi-glassmorphism-ui-hero",
    promptType: "image",
    titleZh: "毛玻璃未来感首屏视觉",
    titleEn: "Glassmorphism SaaS Hero Visual",
    descriptionZh: "适用于 AI 产品官网首屏的抽象流体折射与毛玻璃层叠主视觉背景。",
    descriptionEn:
      "Abstract iridescent glass waves and translucent frosted layers designed as a high-contrast SaaS hero backdrop.",
    tags: ["image", "ui", "abstract", "design"],
    recommendedModels: ["Midjourney v6.1", "Flux 1.1 Pro", "Recraft V3"],
    aspectRatio: "16:9",
    systemPromptZh: "确保左侧或居中保留适合叠加文字的柔和暗部留白区域。",
    systemPromptEn:
      "Preserve generous clean negative space for headline legibility while keeping sharp optical glass refraction.",
    userPromptZh:
      "极简未来感科技官网首屏抽象主视觉：层叠的半透明磨砂玻璃曲面与柔和彩虹色散光带，背景为深邃 {{baseTone}}，左侧留白便于排版标题，光线追踪焦散质感，极高精致度，无文字。",
    userPromptEn:
      "Minimalist futuristic SaaS hero background featuring layered frosted glass ribbons and subtle iridescent light dispersion over a deep {{baseTone}} canvas, generous left negative space for typography, physically accurate raytraced caustics, no text.",
    variables: [
      {
        name: "baseTone",
        defaultValue: "午夜曜石蓝",
        description: "底色基调",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [17, 24, 39],
      endRgb: [99, 102, 241],
      accentRgb: [56, 189, 248],
    },
    caption: "16:9 毛玻璃官网主视觉样例预览",
  }),
  buildVisualSeed({
    id: "ink-wash-mountain-scroll",
    promptType: "image",
    titleZh: "新中式水墨山河长卷",
    titleEn: "Neo-Chinese Ink Wash Landscape",
    descriptionZh: "融合宋代青绿山水意境与现代极简留白，适合壁纸、书封与品牌视觉。",
    descriptionEn:
      "Song-dynasty blue-green ink wash aesthetic paired with contemporary minimalist negative space.",
    tags: ["image", "chinese-art", "illustration"],
    recommendedModels: ["Seedream 3", "Midjourney v6.1", "Flux 1.1 Pro"],
    aspectRatio: "16:9",
    systemPromptZh: "讲究墨分五色、计白当黑与宣纸晕染层次，避免俗艳高饱和配色。",
    systemPromptEn:
      "Balance ink wash tonal gradations, mineral pigments, and expansive rice-paper negative space.",
    userPromptZh:
      "新中式青绿水墨山水长卷：层峦叠嶂的 {{landscape}} 隐现于云海薄雾间，石青石绿点染山脊，远景一叶扁舟，大片宣纸留白与细腻淡墨晕染，宋画气韵与当代极简构图融合，无印章乱码。",
    userPromptEn:
      "Neo-Chinese Song-dynasty ink wash scroll of {{landscape}} emerging through drifting cloud sea, subtle mineral azurite and malachite accents along mountain ridges, tiny solitary boat in distant mist, expansive rice-paper negative space, refined minimalism.",
    variables: [
      {
        name: "landscape",
        defaultValue: "秋日喀斯特孤峰与松林幽谷",
        description: "山水景致主题",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [226, 232, 240],
      endRgb: [15, 118, 110],
      accentRgb: [51, 65, 85],
    },
    caption: "16:9 新中式水墨山河样例预览",
  }),
];

/**
 * 内置 8 条精选生视频（video）Prompt 种子，明确运镜、时长与画幅，并附带真实 PNG 封面与精确 SHA-256。
 */
export const VIDEO_PROMPT_STORE_SEEDS: PromptStoreEntryDetail[] = [
  buildVisualSeed({
    id: "fpv-drone-coastal-cliff",
    promptType: "video",
    titleZh: "FPV 无人机海岸悬崖穿越",
    titleEn: "FPV Drone Coastal Cliff Flythrough",
    descriptionZh: "高速贴崖俯冲与海浪飞沫并行的电影级 FPV 穿越镜头，运动连贯无果冻畸变。",
    descriptionEn:
      "High-speed cinematic FPV dive skimming volcanic coastal cliffs and crashing surf at golden hour.",
    tags: ["video", "fpv", "aerial", "cinematic"],
    recommendedModels: ["Sora", "Kling 1.6", "Veo 3", "Runway Gen-4"],
    aspectRatio: "16:9",
    cameraMotion: "FPV rapid dive & bank right",
    durationSec: 8,
    systemPromptZh: "按时间分段明确 FPV 俯冲轨迹、速度变化与物理浪花细节。",
    systemPromptEn:
      "Choreograph continuous FPV flight trajectory, banking angle, and physical water spray continuity.",
    userPromptZh:
      "8 秒电影级 FPV 无人机一镜到底：黄金日落时分从 {{location}} 峭壁顶端高速俯冲，紧贴海面浪花向右压弯掠过天然海蚀拱门，镜头保持丝滑稳定，温暖逆光水雾飞溅，24fps 电影运动模糊。",
    userPromptEn:
      "8-second continuous cinematic FPV drone shot at golden hour: rapid dive from the crest of {{location}} cliffs, skimming above crashing white surf, banking smoothly right through a sea arch, warm backlit mist spray, natural 24fps motion blur.",
    variables: [
      {
        name: "location",
        defaultValue: "冰岛黑沙滩玄武岩海岸",
        description: "海岸地貌地点",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [30, 58, 138],
      endRgb: [234, 88, 12],
      accentRgb: [253, 186, 116],
    },
    caption: "16:9 / 8s FPV 海岸穿越封面预览",
  }),
  buildVisualSeed({
    id: "luxury-watch-macro-orbit",
    promptType: "video",
    titleZh: "高定腕表微距环绕运镜",
    titleEn: "Luxury Watch Macro Orbit",
    descriptionZh: "商业广告级慢速环绕特写，呈现齿轮运转、蓝宝石镜面扫光与拉丝金属质感。",
    descriptionEn:
      "Commercial macro orbital sweep revealing mechanical watch gears, sapphire reflections, and brushed steel.",
    tags: ["video", "product", "commercial", "macro"],
    recommendedModels: ["Veo 3", "Kling 1.6", "Runway Gen-4"],
    aspectRatio: "16:9",
    cameraMotion: "Slow 180-degree macro orbit",
    durationSec: 6,
    systemPromptZh: "保持主体绝对稳定、扫光平滑可控与机械指针匀速运动。",
    systemPromptEn:
      "Maintain razor-sharp product geometry, smooth specular light sweep, and physically consistent movement.",
    userPromptZh:
      "6 秒高端商业广告视频：微距机械臂镜头围绕 {{productName}} 缓慢环绕 180 度，一道冷白轮廓光缓缓扫过蓝宝石表镜与精钢倒角，内部镂空摆轮平稳律动，深黑丝绒暗调背景，超高锐度。",
    userPromptEn:
      "6-second luxury commercial macro video: motorized camera slowly orbits 180 degrees around {{productName}}, a crisp key-light reflection glides across the sapphire crystal and chamfered lugs while the balance wheel ticks smoothly, pitch-black studio backdrop.",
    variables: [
      {
        name: "productName",
        defaultValue: "钛金属镂空陀飞轮机械腕表",
        description: "高定产品主体",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [15, 23, 42],
      endRgb: [71, 85, 105],
      accentRgb: [212, 175, 55],
    },
    caption: "16:9 / 6s 商业产品微距环绕封面预览",
  }),
  buildVisualSeed({
    id: "hyperlapse-tokyo-shibuya",
    promptType: "video",
    titleZh: "东京涩谷黄昏延时摄影",
    titleEn: "Tokyo Shibuya Sunset Hyperlapse",
    descriptionZh: "蓝调时刻移动延时镜头，车流光轨、霓虹渐亮与人潮涌动平滑过渡。",
    descriptionEn:
      "Day-to-night moving hyperlapse capturing blue-hour skyline, glowing traffic trails, and pedestrian rhythm.",
    tags: ["video", "hyperlapse", "city"],
    recommendedModels: ["Sora", "Veo 3", "Kling 1.6"],
    aspectRatio: "16:9",
    cameraMotion: "Forward tracking hyperlapse",
    durationSec: 10,
    systemPromptZh: "明确天空色温渐变、长曝光车流拖尾与镜头稳定推进节奏。",
    systemPromptEn:
      "Describe smooth sky transition from dusk to blue hour, light trails, and stabilized forward hyperlapse.",
    userPromptZh:
      "10 秒电影级移动延时摄影：镜头沿 {{street}} 高架步道平稳前推，天空由绯红晚霞迅速过渡至深蓝夜幕，楼宇巨幕与街灯次第亮起，车流化作丝绸般红白光轨，色彩浓郁干净。",
    userPromptEn:
      "10-second stabilized forward hyperlapse along {{street}}: sunset crimson sky smoothly shifts into deep blue hour as neon billboards illuminate and traffic streaks into silky red-and-white light trails, crisp 4K cinema grade.",
    variables: [
      {
        name: "street",
        defaultValue: "东京涩谷十字路口空中连廊",
        description: "城市地标街道",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [76, 29, 149],
      endRgb: [219, 39, 119],
      accentRgb: [56, 189, 248],
    },
    caption: "16:9 / 10s 城市黄昏移动延时封面预览",
  }),
  buildVisualSeed({
    id: "dolly-in-rainy-cafe",
    promptType: "video",
    titleZh: "雨夜咖啡馆推镜叙事",
    titleEn: "Rainy Cafe Cinematic Dolly-In",
    descriptionZh: "透过挂满雨滴的橱窗缓缓推镜进入暖黄咖啡馆，聚焦手冲蒸汽与安静氛围。",
    descriptionEn:
      "Slow cinematic dolly-in through rain-streaked glass into a warm jazz cafe with rising pour-over steam.",
    tags: ["video", "cinematic", "storytelling"],
    recommendedModels: ["Sora", "Veo 3", "Runway Gen-4"],
    aspectRatio: "16:9",
    cameraMotion: "Slow dolly-in with rack focus",
    durationSec: 6,
    systemPromptZh: "刻画焦点从窗外雨滴过渡到室内人物的跟焦层次与冷暖色温反差。",
    systemPromptEn:
      "Specify rack focus from raindrops on exterior glass to warm interior subject with tungsten-vs-blue contrast.",
    userPromptZh:
      "6 秒治愈系电影推镜：摄影机从雨夜街边缓缓推向挂满水珠的木框玻璃窗，焦点由玻璃雨滴平稳拉焦至室内木桌上的 {{focusSubject}}，袅袅热气在琥珀色钨丝灯光中升腾，浅景深 50mm 镜头。",
    userPromptEn:
      "6-second slow cinematic dolly-in on a rainy evening: camera glides toward a raindrop-covered wooden cafe window, racking focus from exterior water beads onto {{focusSubject}} inside, delicate steam curling through warm tungsten light, 50mm shallow depth of field.",
    variables: [
      {
        name: "focusSubject",
        defaultValue: "刚冲好的手冲咖啡与翻开的皮面笔记本",
        description: "室内聚焦主体",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [30, 41, 59],
      endRgb: [180, 83, 9],
      accentRgb: [253, 224, 71],
    },
    caption: "16:9 / 6s 雨夜咖啡馆推镜封面预览",
  }),
  buildVisualSeed({
    id: "liquid-metal-brand-reveal",
    promptType: "video",
    titleZh: "液态金属品牌片头演绎",
    titleEn: "Liquid Metal Brand Reveal",
    descriptionZh: "镜面液态铬金属在暗场中优雅汇聚成型，适合科技发布会与片头 Logo 演绎。",
    descriptionEn:
      "Sleek liquid chrome waves converging in a dark studio for keynote openers and brand reveals.",
    tags: ["video", "motion-design", "3d", "brand"],
    recommendedModels: ["Runway Gen-4", "Kling 1.6", "Veo 3"],
    aspectRatio: "16:9",
    cameraMotion: "Smooth push-in with subtle roll",
    durationSec: 5,
    systemPromptZh: "强调流体表面张力、高光反射连续性与极简暗场高级感。",
    systemPromptEn:
      "Emphasize high-viscosity fluid tension, clean studio reflections, and crisp silhouette convergence.",
    userPromptZh:
      "5 秒未来感品牌动态视觉：暗黑极简空间中，银色液态铬金属流体伴随 {{accentGlow}} 边缘辉光优雅翻涌，在零重力下汇聚成抽象的 {{brandShape}} 轮廓，镜面反射丝滑连贯，120fps 质感慢放。",
    userPromptEn:
      "5-second futuristic motion-design opener in a dark obsidian void: mirror-polished liquid chrome ripples with subtle {{accentGlow}} rim glow, gracefully converging in zero gravity into an abstract {{brandShape}} sculpture, silky specular reflections.",
    variables: [
      {
        name: "accentGlow",
        defaultValue: "冰蓝色",
        description: "金属边缘辉光颜色",
        type: "text",
        required: true,
      },
      {
        name: "brandShape",
        defaultValue: "莫比乌斯环",
        description: "汇聚后的几何形态",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [15, 23, 42],
      endRgb: [148, 163, 184],
      accentRgb: [56, 189, 248],
    },
    caption: "16:9 / 5s 液态金属片头封面预览",
  }),
  buildVisualSeed({
    id: "stop-motion-origami-city",
    promptType: "video",
    titleZh: "定格动画折纸微缩城市",
    titleEn: "Stop-Motion Origami Miniature City",
    descriptionZh: "12fps 手工定格动画质感，折纸建筑、纸船与微缩森林逐帧展开生长。",
    descriptionEn:
      "Charming 12fps handcrafted stop-motion where origami buildings and paper trees unfold frame by frame.",
    tags: ["video", "stop-motion", "creative"],
    recommendedModels: ["Sora", "Kling 1.6", "Runway Gen-4"],
    aspectRatio: "16:9",
    cameraMotion: "Gentle overhead tilt-shift pan",
    durationSec: 8,
    systemPromptZh: "保留轻微手工定格帧率跳动感、真实卡纸纤维与微缩移轴景深。",
    systemPromptEn:
      "Preserve authentic handcrafted stop-motion cadence, paper crease fiber detail, and miniature tilt-shift depth.",
    userPromptZh:
      "8 秒手工定格动画短片：在温暖木桌面上，彩色特种纸折成的 {{paperWorld}} 随节奏逐帧折叠升起，纸质白云缓慢飘过，微缩移轴镜头轻微平移，12fps 细腻定格节奏，柔和台灯光影。",
    userPromptEn:
      "8-second handcrafted stop-motion short on a warm oak tabletop: pastel cardstock folds itself frame by frame into {{paperWorld}}, tiny paper clouds drift overhead, gentle tilt-shift miniature pan, charming 12fps stop-motion cadence.",
    variables: [
      {
        name: "paperWorld",
        defaultValue: "海滨灯塔小镇与折纸帆船",
        description: "折纸微缩世界主题",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [251, 113, 133],
      endRgb: [251, 191, 36],
      accentRgb: [254, 249, 195],
    },
    caption: "16:9 / 8s 定格动画折纸城市封面预览",
  }),
  buildVisualSeed({
    id: "vertical-skincare-splash",
    promptType: "video",
    titleZh: "竖屏护肤品水花高速慢镜",
    titleEn: "Vertical Skincare Splash Slow-Mo",
    descriptionZh: "适配短视频与广告投放的 9:16 竖屏超高速慢动作，清透水花环绕瓶身绽放。",
    descriptionEn:
      "9:16 vertical ultra-slow-motion beauty shot with crystal-clear water ribbons orbiting a frosted serum bottle.",
    tags: ["video", "vertical", "commercial", "beauty"],
    recommendedModels: ["Kling 1.6", "Veo 3", "Runway Gen-4"],
    aspectRatio: "9:16",
    cameraMotion: "Locked-off ultra slow motion",
    durationSec: 5,
    systemPromptZh: "突出 9:16 竖屏居中主体构图、水珠晶莹折射与高速摄影清晰度。",
    systemPromptEn:
      "Keep centered 9:16 vertical framing, crisp high-speed water droplets, and clean backlit studio highlights.",
    userPromptZh:
      "5 秒 9:16 竖屏美妆商业慢镜：居中悬浮的 {{bottle}} 被一圈晶莹剔透的清泉水花高速慢动作环绕溅起，明亮通透的 {{bgMood}} 棚拍背光穿透液体折射柔和光斑，1000fps Phantom 高速摄影质感。",
    userPromptEn:
      "5-second 9:16 vertical beauty commercial in 1000fps slow motion: centered {{bottle}} surrounded by a graceful crown of crystal-clear water droplets blooming in mid-air, bright {{bgMood}} studio backlight creating clean liquid caustics.",
    variables: [
      {
        name: "bottle",
        defaultValue: "浅青瓷色磨砂玻璃精华滴管瓶",
        description: "产品瓶身描述",
        type: "text",
        required: true,
      },
      {
        name: "bgMood",
        defaultValue: "薄荷白晨光",
        description: "背景光影氛围",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [153, 246, 228],
      endRgb: [20, 184, 166],
      accentRgb: [240, 253, 250],
    },
    caption: "9:16 / 5s 竖屏护肤水花慢镜封面预览",
  }),
  buildVisualSeed({
    id: "aerial-autumn-forest-reveal",
    promptType: "video",
    titleZh: "航拍拉升秋林晨雾",
    titleEn: "Aerial Pull-Back Autumn Mist Forest",
    descriptionZh: "纪录片质感航拍缓缓拉升，从林间薄雾揭示漫山金红秋林与蜿蜒碧绿溪流。",
    descriptionEn:
      "Documentary-grade aerial pull-back rising through morning valley fog to reveal crimson autumn forest and emerald river.",
    tags: ["video", "nature", "aerial", "documentary"],
    recommendedModels: ["Veo 3", "Sora", "Kling 1.6"],
    aspectRatio: "16:9",
    cameraMotion: "Slow crane-up & pull-back",
    durationSec: 10,
    systemPromptZh: "以自然纪录片运镜语言描述平稳匀速拉升、云雾流动与植被色彩层次。",
    systemPromptEn:
      "Use serene nature-documentary camera pace with steady pull-back, drifting valley mist, and rich autumn foliage.",
    userPromptZh:
      "10 秒自然纪录片级航拍拉升镜头：清晨微光中摄影机从 {{foreground}} 缓缓垂直上升并向后拉远，穿透乳白色山谷晨雾，逐渐展现绵延起伏的红枫金桦林海与翡翠色蜿蜒河流，柔和侧逆光，8K IMAX 纪录片色彩。",
    userPromptEn:
      "10-second BBC nature-documentary aerial pull-back: camera slowly rises and pulls back from {{foreground}} through drifting white valley mist, revealing a vast tapestry of crimson maple and golden birch forest winding along an emerald river, soft dawn sidelight.",
    variables: [
      {
        name: "foreground",
        defaultValue: "覆盖薄霜的木质山间吊桥",
        description: "起幅前景元素",
        type: "text",
        required: true,
      },
    ],
    palette: {
      startRgb: [154, 52, 18],
      endRgb: [217, 119, 6],
      accentRgb: [209, 250, 229],
    },
    caption: "16:9 / 10s 航拍秋林晨雾封面预览",
  }),
];
