import { describe, expect, it } from "vitest";
import {
  DatabaseAdapter,
  PromptDB,
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
  collectReferencedPromptMedia,
  extractEmbeddedMediaReferencesFromText,
  extractPromptMediaReferences,
  extractPromptWriteMediaRefs,
  readPromptDeleteMediaCandidates,
} from "@prompthub/db";
import {
  QUOTED_MEDIA_FORMS,
  RELATIVE_MEDIA_FORMS,
} from "./helpers/prompt-media-markdown-cases";

const IMAGE_PATH = "/api/media/images/";
const PUNCTUATION = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"];
const ENTITIES = [
  ["&#45;", "-"],
  ["&#0000045;", "-"],
  ["&#x2d;", "-"],
  ["&#X00002D;", "-"],
  ["&#0;", "\uFFFD"],
  ["&#xD800;", "\uFFFD"],
  ["&#x110000;", "\uFFFD"],
  ["&#9999999;", "\uFFFD"],
  ["&#x1F4F7;", "📷"],
  ["&amp;", "&"],
  ["&hyphen;", "\u2010"],
  ["&dash;", "\u2010"],
  ["&period;", "."],
  ["&lowbar;", "_"],
  ["&num;", "#"],
  ["&quest;", "?"],
  ["&percnt;", "%"],
  ["&lpar;", "("],
  ["&rpar;", ")"],
  ["&lsqb;", "["],
  ["&rsqb;", "]"],
  ["&lcub;", "{"],
  ["&rcub;", "}"],
  ["&plus;", "+"],
  ["&equals;", "="],
  ["&commat;", "@"],
  ["&tilde;", "\u02DC"],
  ["&excl;", "!"],
  ["&dollar;", "$"],
  ["&ast;", "*"],
  ["&comma;", ","],
  ["&semi;", ";"],
  ["&Hat;", "^"],
  ["&grave;", "`"],
  ["&verbar;", "|"],
  ["&apos;", "'"],
  ["&quot;", '"'],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&nbsp;", "\u00A0"],
  ["&NotEqualTilde;", "\u2242\u0338"],
  ["&fjlig;", "fj"],
  ["&#32;", " "],
] as const;

const EXTERNAL_DESTINATIONS = [
  "https://example.org/dir(1)/api/media/images/other.png",
  "https&colon;&sol;&sol;example.org/dir&lpar;1&rpar;/api/media/images/other.png",
  "https://[::1]/api/media/images/other.png",
  "https://example.org/dir\\)/api/media/images/other.png",
  "https://example.org/dir,local\\-image://other.png",
  "https://host.example/a;other=/api/media/images/other.png",
  "https://example.org/api/media/images/other.png",
  "//cdn.example.org/api/media/images/other.png",
  "https\\:\\/\\/example\\.org\\/api\\/media\\/images\\/other.png",
  "https&colon;&sol;&sol;example&period;org&sol;api&sol;media&sol;images&sol;other.png",
  "https://example.org&#47;api&#47;media&#47;images&#47;other.png",
  "https://example.org/assets/images/other.png",
  "//cdn.example.org/assets\\/images\\/other.png",
  "https://example.org/search?q=/api/media/images/other.png",
  "https://example.org/path/local\\-image://other.png",
  "https://example.org/path?src=assets/images/other.png",
];

/**
 * 同时核对保护盘点和写入校验，保留原始拼写供单层文件身份核实。
 * @throws {Error} 两个入口对同一段正文的解释不一致时测试失败。
 */
function imageNames(text: string): Set<string> {
  const protectedNames = {
    images: new Set<string>(),
    videos: new Set<string>(),
  };
  extractEmbeddedMediaReferencesFromText(text, protectedNames);
  const names = extractPromptWriteMediaRefs({ userPrompt: text })
    .filter((ref) => ref.kind === "images")
    .map((ref) => ref.fileName);
  const keys = new Set(names.map((name) => name.normalize("NFC").toLowerCase()));
  expect(protectedNames.images).toEqual(keys);
  return new Set(names);
}

/**
 * 路径分隔符和冒号只能出现在协议结构或尾部，不能把解码后的多段路径变成基名。
 * @throws {never} 只构造文本，不读写磁盘。
 */
function punctuationFixture(mark: string): [string, string] {
  if (mark === "/") {
    return ["\\/api\\/media\\/images\\/slash.png", "slash.png"];
  }
  if (mark === ":") {
    return ["local-image\\://colon.png", "colon.png"];
  }
  if (mark === "\\") {
    return ["local-image://backslash.png\\\\", "backslash.png"];
  }
  return [IMAGE_PATH + "a\\" + mark + "b.png", "a" + mark + "b.png"];
}

describe("CommonMark 媒体目标", () => {
  it.each(PUNCTUATION)("转义 ASCII 标点 %s 在不同定界方式下不会截断路径", (mark) => {
    const [path, name] = punctuationFixture(mark);
    const references = [
      "![图](" + path + ")",
      "![图](<" + path + ">)",
      "![图][r]\n\n[r]:" + path,
      "![图][r]\n\n[r]: <" + path + ">",
      '<img src="' + path + '">',
      "<img src='" + path + "'>",
    ];
    for (const reference of references) {
      expect(imageNames(reference), reference).toContain(name);
    }
  });

  it.each(ENTITIES)("字符引用 %s 同时保留原文和渲染名", (raw, decoded) => {
    const text = "![图](<" + IMAGE_PATH + "left" + raw + "right.png>)";
    const result = imageNames(text);
    expect(result).toContain("left" + raw + "right.png");
    expect(result).toContain("left" + decoded + "right.png");
  });

  it("转义右括号不会生成一串被截短的虚假目标，未闭合时仍保护桌面尾分隔符", () => {
    const escaped = imageNames("![图](/api/media/images/a\\)b\\)c.png)");
    expect(escaped).toContain("a)b)c.png");
    expect(escaped).not.toContain("a");
    expect(escaped).not.toContain("a)b");
    expect(imageNames("![图](local-image://legacy.png\\)")).toContain("legacy.png");
  });

  it("禁止递归解码、吞掉无效引用或将非标点当成转义", () => {
    const examples = [
      "&#00000045;",
      "&#x000002d;",
      "&hat;",
      "&unknown;",
      "&#45",
      "&dash",
    ];
    for (const raw of examples) {
      const result = imageNames("![图](" + IMAGE_PATH + "a" + raw + "b.png)");
      expect(result).toContain("a" + raw + "b.png");
      expect(result).not.toContain("a-b.png");
    }

    for (const encoded of ["\\&#45;", "&amp;#45;", "&#38;#45;"]) {
      const names = imageNames("![图](" + IMAGE_PATH + "a" + encoded + "b.png)");
      expect(names).toContain("a&#45;b.png");
      expect(names).not.toContain("a-b.png");
    }
    expect(imageNames("![图](/api/media/images/a\\zb.png)")).not.toContain("azb.png");
  });

  it("跨多处字符缩短、原样与编码前缀、链接标题仍能找回每个原文边界", () => {
    const text = [
      "&#x1F4F7; &NotEqualTilde; ![1](\\/api\\/media\\/images\\/a\\)b.png '标题')",
      "![2](/api/media/images/c&#32;d.png)",
      "![3](local\\-image&colon;&sol;&sol;x&amp;y.png)",
      "![4][r]",
      "",
      "[r]: <&#x2f;api&#x2f;media&#x2f;images&#x2f;a\\>b.png>",
    ].join("\n");
    const result = imageNames(text);
    for (const file of ["a)b.png", "c d.png", "x&y.png", "x&amp;y.png", "a>b.png"]) {
      expect(result).toContain(file);
    }
  });

  it("编码的路径分隔符不能解禁多段路径", () => {
    for (const separator of ["&sol;", "&bsol;", "&colon;", "\\/", "\\\\"]) {
      const ref = "![图](" + IMAGE_PATH + ".." + separator + "private.png)";
      expect(imageNames(ref)).not.toContain("private.png");
    }
  });

  it("仅由转义前缀形成的现行正文、历史快照、备注及 Skill 引用都能穿过预筛", () => {
    const db = new DatabaseAdapter(":memory:");
    try {
      db.exec(SCHEMA_TABLES);
      db.exec(SCHEMA_INDEXES);
      const prompts = new PromptDB(db);
      const record = prompts.create({
        title: "验证引用范围",
        userPrompt: "![历史][ref]\n\n[ref]: &#47;api&#47;media&#47;images&#47;old&#45;version.png",
        notes: "![备注](local\\-image://note\\_1.png)",
      });
      prompts.update(record.id, {
        userPrompt: "![新图](<\\/api\\/media\\/images\\/now\\>1.png>)",
      });
      prompts.createVersion(record.id, "[视频](local\\-video://old\\-note.mp4)");

      const createdAt = Date.now();
      const skillId = "media-skill";
      const insertSkill = db.prepare(
        "INSERT INTO skills (id, name, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      );
      insertSkill.run(
        skillId,
        "转义路径",
        "![技能](&sol;api&sol;media&sol;images&sol;skill&#x2d;now.png)",
        createdAt,
        createdAt,
      );
      const insertVersion = db.prepare(
        "INSERT INTO skill_versions (id, skill_id, version, content, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      insertVersion.run(
        "history",
        skillId,
        1,
        "[存档](assets\\/videos\\/old&hyphen;skill.mp4)",
        createdAt,
      );
      const references = collectReferencedPromptMedia(db);
      const images = [
        "old-version.png",
        "note_1.png",
        "now>1.png",
        "skill-now.png",
      ];
      for (const name of images) {
        expect(references.images).toContain(name);
      }
      expect(references.videos).toContain("old-note.mp4");
      expect(references.videos).toContain("old‐skill.mp4");
      expect(readPromptDeleteMediaCandidates(db, record.id)).toEqual({
        images: [],
        videos: [],
      });
    } finally {
      db.close();
    }
  });

  it("未定界的带空格原文只兜底本地路径，混排的外链不影响相邻站内目标", () => {
    const names = {
      images: new Set<string>(),
      videos: new Set<string>(),
    };
    const text = [
      "本地 local-image://file name.png 与 https://example.org/api/media/images/other.png",
      "![图](<https://host.example/path /api/media/images/other.png>)",
      "![外](https://host.example/a&lpar;b&rpar;c.png)![内](\\/api/media/images/a\\-b.png)",
      "![https://example.org/x](/api/media/images/title.png)",
      '<img src="https://host.example/dir(1)/api/media/images/other.png">',
    ].join("\n");
    extractEmbeddedMediaReferencesFromText(text, names, {
      images: ["other.png", "file name.png"],
      videos: [],
    });
    expect(names.images).toContain("file name.png");
    expect(names.images).toContain("a-b.png");
    expect(names.images).toContain("title.png");
    expect(names.images).not.toContain("other.png");
    expect(imageNames(text)).not.toContain("other.png");
  });

  it("普通外站文本的括号或 IPv6 方括号不会把地址拆成站内路径", () => {
    for (const address of EXTERNAL_DESTINATIONS) {
      expect(imageNames(address)).toEqual(new Set());
    }
  });

  it("类似外站属性或尖括号的正文仍能嵌入独立的本地图片目标", () => {
    const mixed = [
      'src="https://example.org/text ![图](/api/media/images/a\\-b.png)"',
      "![外](<https://example.org/text ![内](\\/api/media/images/a&#45;b.png) >",
      "![外](<https://example.org/text ![内](  <&sol;api/media/images/a&#45;b.png>) >",
    ];
    for (const text of mixed) {
      expect(imageNames(text)).toContain("a-b.png");
    }
  });

  it.each(EXTERNAL_DESTINATIONS)("单独或混排外站地址 %s 均不保护同名本地文件", (url) => {
    for (const link of ["![图](" + url + ")", "[r]:<" + url + ">", "[r]:" + url]) {
      expect(imageNames(link)).toEqual(new Set());
      const names = {
        images: new Set<string>(),
        videos: new Set<string>(),
      };
      extractEmbeddedMediaReferencesFromText("![图](local-image://keep.png) " + link, names, {
        images: ["other.png"],
        videos: [],
      });
      expect(names.images).toContain("keep.png");
      expect(names.images).not.toContain("other.png");
    }
  });
});

const UNMANAGED_ROUTES = [
  "https://example.org/api/media/images/other.png",
  "https://localhost/api/media/images/other.png",
  "https://example.org/a/../api/media/images/other.png",
  "https&colon;&sol;&sol;example.org/../api/media/images/other.png",
  "https:\\/\\/example.org\\/api\\/media\\/images\\/other.png",
  "//cdn.example.com/api/media/images/other.png",
  "//localhost/assets/images/other.png",
  "&sol;&sol;cdn.example.com/../api/media/images/other.png",
  "/foo/api/media/images/other.png",
  "/foo/assets/images/other.png",
  "foo/bar/../api/media/images/other.png",
  "/foo?src=/api/media/images/other.png",
  "/foo#assets/images/other.png",
  "/api/media/images/sub/other.png",
  "/api/media/images/sub%2Fother.png",
  "/api/media/images/../other.png",
  "/api/media/images/other.png/../../discarded",
  "/api/media/images/other.png/../next/ignored.png",
  "/api/media/images/%2E%2E",
  "/api/media/images/other.png/..",
  "/api/media/images/other.png/%2E.",
  "/api/media/images/other.png/./",
  "/assets/images/other.png/../",
  "foo&sol;bar/../redirect/api/media/images/other.png",
  "/api/media/images/%2Fother.png",
  "/assets/images/dir/other.png",
  "/assets/videos/sub/other.mp4",
  "/assets/images-extra/other.png",
];

/**
 * 完整目标进入盘点和提交校验，既不能从外链中另起一段，也不能把路径折叠前的同名段复活。
 * @throws {Error} 断言轨迹不一致时由测试框架报告。
 */
function expectNoLocalRoute(address: string): void {
  const text = "![图](" + address + ")";
  expect(extractPromptWriteMediaRefs({
    images: [address],
    videos: [address],
    note: text,
    notes: "[r]: <" + address + ">",
    description: address,
    systemPrompt: "【" + address + "】",
    userPrompt: '<img src="' + address + '">',
    userPromptEn: '![图](' + address + ' "标题")',
  })).toEqual([]);
  const result = {
    images: new Set<string>(),
    videos: new Set<string>(),
  };
  extractEmbeddedMediaReferencesFromText("![本地](./assets/images/keep.png) " + text, result, {
    images: ["other.png"],
    videos: ["other.mp4"],
  });
  expect(result.images).toEqual(new Set(["keep.png"]));
  expect(result.videos).toEqual(new Set());
}

describe("工作区根页的同源相对媒体地址", () => {
  it.each(RELATIVE_MEDIA_FORMS)("正文、备注与版本的 %s 能通过预筛", (name, link) => {
    expect(imageNames(link)).toContain(name);
    for (const entry of [{ note: link }, { notes: link }, { userPromptEn: link }]) {
      expect(extractPromptWriteMediaRefs(entry).map((ref) => ref.fileName)).toContain(name);
    }
  });

  it.each(UNMANAGED_ROUTES)("非受管目标 %s 不命中任何本地名称", expectNoLocalRoute);

  it("结构化地址保留能直接读取的字面字符，正文只在解码后的受管目录取名", () => {
    const literal = "file&sol;name.png";
    const folded = "foo&sol;bar/../api/media/images/other.png";
    const refs = extractPromptWriteMediaRefs({
      images: ["./api/media/images/" + literal, folded],
    });
    expect(refs.map((ref) => ref.fileName)).toEqual([literal, "other.png"]);
    expect(imageNames("![图](" + folded + ")")).not.toContain("other.png");
    expect(imageNames("./api/media/images/" + literal)).toContain(literal);
  });

  it("路径预筛与标准 URL 解析对制表符的处理一致，协议与网络地址仍被排除", () => {
    const image = "./api/media/ima&#9;ges/tab.png";
    const video = "assets/vid\teos/tab.mp4";
    expect(imageNames("![图](" + image + ")")).toContain("tab.png");
    expect(extractPromptWriteMediaRefs({ note: "[片](<" + video + ">)" })).toContainEqual(
      expect.objectContaining({
        kind: "videos",
        fileName: "tab.mp4",
      }),
    );
    expectNoLocalRoute("ht&#9;tps://localhost/api/media/images/other.png");
    expectNoLocalRoute("/&#9;/localhost/api/media/images/other.png");
  });

  it("图片和视频按最终根路由分别保护，查询串、片段和被折叠的目录不改变归属", () => {
    const image = "assets/videos/../../api/media/images/a%20b.png?v=1#top";
    const video = "/api/media/images/a.png/../../videos/clip.mp4";
    const asset = "./assets/./videos/series/../movie.mp4";
    const input = {
      images: [image, video, asset],
      videos: [image, video, asset],
    };
    const refs = extractPromptWriteMediaRefs(input);
    expect(refs.filter((ref) => ref.kind === "images").map((ref) => ref.fileName))
      .toContain("a b.png");
    expect(refs.filter((ref) => ref.kind === "videos").map((ref) => ref.fileName))
      .toEqual(["clip.mp4", "movie.mp4"]);
    expect(refs.map((ref) => ref.fileName)).not.toContain("a.png");
    expect(extractPromptMediaReferences(input)).toEqual({
      images: [],
      videos: [],
    });
  });

  it("同一行连续链接、独立目标、属性及折叠后的文件名仍逐项判断", () => {
    const text = [
      "![外](https://example.org/api/media/images/other.png)![内](api/media/images/one.png)",
      "![非](/foo/assets/images/other.png)![内](../assets/images/two.png)",
      '<img src="./api/./media/images/three.png">',
      "视频 [片段](assets/videos/demo.mp4)",
      "/foo/../api/media/images/four.png",
      "![链接](<a b/../api/media/images/five.png>)",
      "【../api/media/images/six.png】",
      "(1)/../api/media/images/seven.png",
      "说明：assets/[]/../images/eight.png",
    ].join(" ");
    const names = imageNames(text);
    expect(names).not.toContain("other.png");
    for (const file of [
      "one.png",
      "two.png",
      "three.png",
      "four.png",
      "five.png",
      "six.png",
      "seven.png",
      "eight.png",
    ]) {
      expect(names).toContain(file);
    }
    expect(extractPromptWriteMediaRefs({ notes: text })).toContainEqual(expect.objectContaining({
      kind: "videos",
      fileName: "demo.mp4",
    }));
  });

  it("结构化字段、仅历史快照、备注和 Skill 里的分段路径均通过数据库预筛，正文不产生候选", () => {
    const db = new DatabaseAdapter(":memory:");
    try {
      db.exec(SCHEMA_TABLES);
      db.exec(SCHEMA_INDEXES);
      const prompts = new PromptDB(db);
      const record = prompts.create({
        title: "工作区根页",
        userPrompt: "![旧](api/media/sub/../images/old.png)",
        notes: "[视频](../api/./media/videos/note.mp4)",
        images: ["./assets/./images/array.png"],
      });
      prompts.update(record.id, {
        userPrompt: "![当前](./api/./media/images/now.png)",
      });
      prompts.createVersion(record.id, "[版本](api/media/clip/../videos/history.mp4)");
      const now = Date.now();
      db.prepare(
        "INSERT INTO skills (id, name, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        "relative-skill",
        "路径",
        "[技能](assets/./videos/skill.mp4)",
        now,
        now,
      );
      const references = collectReferencedPromptMedia(db);
      for (const image of ["old.png", "now.png", "array.png"]) {
        expect(references.images).toContain(image);
      }
      for (const video of ["note.mp4", "history.mp4", "skill.mp4"]) {
        expect(references.videos).toContain(video);
      }
      expect(readPromptDeleteMediaCandidates(db, record.id)).toEqual({
        images: [],
        videos: [],
      });
    } finally {
      db.close();
    }
  });
});

// 引用块内的两种跨行写法、七个目录与三种文件名对应真实渲染曾漏保的 42 例。
const QUOTE_PATHS = [
  "./api/media/images/",
  "../api/media/images/",
  "api/media/images/",
  "/api/media/foo/%2e./images/",
  "/./api/media/images/",
  "\\.\\/api\\/media\\/images\\/",
  "&period;&sol;api/media/images/",
];
const QUOTE_SPELLINGS = ["a-b.png", "a\\-b.png", "a&#45;b.png"];
const QUOTE_LINKS = QUOTE_PATHS.flatMap((path) =>
  QUOTE_SPELLINGS.flatMap((name) => [
    "> ![图](\n>" + path + name + ")",
    "> ![图][r]\n>\n> [r]:\n>" + path + name,
  ]),
);

const QUOTE_EXCLUSIONS = [
  "https://example.org/api/media/images/other.png",
  "//cdn.example.org/api/media/images/other.png",
  "https://example.org/../../../../api/media/images/other.png",
  "//cdn.example.org/../../../../assets/images/other.png",
  "&sol;&sol;cdn.example.org/../../../api/media/images/other.png",
  "https&colon;&sol;&sol;example.org/../../../api/media/images/other.png",
  "https://example.org/ab(local-image://other.png)",
  "https://example.org/a?src=local-video://other.mp4",
  "/foo/api/media/images/other.png",
  "/foo/../other/assets/images/other.png",
  "/unrelated?src=./api/media/images/other.png",
];

describe("Markdown 容器中的媒体引用", () => {
  it.each(QUOTE_LINKS)("换行处的引用标记不改变同源目标 %s", (link) => {
    expect(imageNames(link)).toContain("a-b.png");
  });

  it.each(QUOTED_MEDIA_FORMS)("正文与历史备注按同一规则保护 %s", (name, link) => {
    expect(imageNames(link)).toContain(name);
    for (const entry of [{ note: link }, { notes: link }, { userPromptEn: link }]) {
      expect(extractPromptWriteMediaRefs(entry).map((ref) => ref.fileName)).toContain(name);
    }
  });

  it.each(QUOTE_EXCLUSIONS)("原文与去前缀后的引用块均不把 %s 误当本地路径", (url) => {
    const texts = [
      "参见[^doc]\n\n[^doc]: ![图](" + url + ")",
      "参见[^doc]\n\n[^doc]: ![图](<" + url + ">)",
      "> ![外](\n>" + url + ")",
      ">> ![外](\n>><" + url + ">)",
      "> > ![外][r]\n> >\n> > [r]:\n> >" + url,
      "- > ![外](\n  >" + url + ")",
      "12. > ![外][r]\n    >\n    > [r]:\n    ><" + url + ">",
    ];
    for (const text of texts) {
      expect(extractPromptWriteMediaRefs({ userPrompt: text }), text).toEqual([]);
      const names = {
        images: new Set<string>(),
        videos: new Set<string>(),
      };
      extractEmbeddedMediaReferencesFromText(text + "\n> ![图](\n>./assets/images/keep.png)", names, {
        images: ["other.png"],
        videos: ["other.mp4"],
      });
      expect(names.images, text).toEqual(new Set(["keep.png"]));
      expect(names.videos, text).toEqual(new Set());
    }
  });

  it("尖括号目标内的空格经渲染后属于路径，真正的协议相对地址仍是外站", () => {
    const path = "//cdn.example.org/../../../../api/media/images/space.png";
    expect(imageNames("> ![图](\n>< " + path + " >)")).toContain("space.png ");
    expect(imageNames("> ![图](\n><" + path + ">)").size).toBe(0);
  });

  it("顶层和嵌套引用最多缩进三格，列表或脚注续行另有父级缩进", () => {
    expect(imageNames("   >./api/media/images/top.png")).toContain("top.png");
    expect(imageNames(">    >./api/media/images/nested.png")).toContain("nested.png");
    expect(imageNames("    >./api/media/images/sample.png")).not.toContain("sample.png");
    expect(imageNames(">     >./api/media/images/sample.png")).not.toContain("sample.png");
    expect(imageNames("12. 项目\n    > ![图](\n    >./api/media/images/item.png)")).toContain("item.png");
    expect(imageNames("注[^n]\n\n[^n]:\n    > ![图](\n    >./api/media/images/note.png)")).toContain("note.png");
  });

  it("只移除行首容器标记，保留行内符号、表格转义和其他段落的原名", () => {
    const text = [
      "> > ![图](\n> ><./api/media/images/a\\>b.png>)",
      "| 图 | 标题 |\n| --- | --- |\n| ![图](./api/media/images/a\\|b.png) | A\\|B |",
      "![图](<local-image://a &amp; b.png>)",
      "![图](>dir/../api/media/images/inline.png)",
    ].join("\n\n");
    const names = imageNames(text);
    for (const name of ["a>b.png", "a|b.png", "a &amp; b.png", "a & b.png", "inline.png"]) {
      expect(names).toContain(name);
    }
  });

  it("列表内的视频引用保留本地协议、同源路由和引用定义的解释", () => {
    const text = [
      "1. - > [甲](\n     >../api/media/videos/a.mp4)",
      "-\t> [乙](\r\t>local-video://b.mp4)",
      "> > [丙][v]\n> >\n> > [v]:\n> ><./assets/videos/c.mp4>",
    ].join("\n\n");
    const names = extractPromptWriteMediaRefs({ notes: text })
      .filter((entry) => entry.kind === "videos")
      .map((entry) => entry.fileName);
    expect(names).toEqual(expect.arrayContaining(["a.mp4", "b.mp4", "c.mp4"]));
  });
});
