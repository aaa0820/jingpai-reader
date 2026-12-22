// 自动分类：网络小说 / 出版图书 两大类。客户端预览与服务端入库共用同一套规则。
export const CATEGORIES = {
'网络小说': ['玄幻', '仙侠', '都市', '历史', '科幻', '悬疑', '游戏', '言情', '其他'],
'出版图书': ['文学', '历史', '社科', '经济理财', '心理', '科普', '传记', '工具书', '其他'],
};

const RULES = [
// [大类, 小类, 关键词, 权重]
['网络小说', '玄幻', ['玄幻', '斗气', '斗破', '异界', '魔法大陆', '武魂', '血脉觉醒', '废柴流', '玄幻小说'], 3],
['网络小说', '仙侠', ['仙侠', '修仙', '修真', '仙界', '渡劫', '飞升', '宗门', '灵气复苏', '洪荒'], 3],
['网络小说', '都市', ['都市', '重生都市', '兵王', '赘婿', '神医', '透视', '校花', '都市小说', '职场小说'], 3],
['网络小说', '科幻', ['科幻小说', '末世', '星际', '机甲', '无限流', '诸天', '穿越诸天', '赛博朋克小说'], 3],
['网络小说', '悬疑', ['悬疑小说', '盗墓', '灵异', '恐怖小说', '推理小说', '诡异', '惊悚小说'], 3],
['网络小说', '游戏', ['网游', '游戏小说', '电竞小说', '虚拟现实游戏', '全息游戏'], 3],
['网络小说', '言情', ['言情小说', '总裁文', '甜宠', '古言', '现言', '耽美', '女频', '宫斗小说'], 3],
['网络小说', '历史', ['历史小说', '架空历史', '穿越古代', '三国小说', '大明小说', '大唐小说', '争霸天下'], 3],
['出版图书', '经济理财', ['理财', '投资', '股票', '基金', '经济学', '金融', '商业', '创业', '营销', '管理学', '财富', '巴菲特', '纳斯达克'], 3],
['出版图书', '心理', ['心理学', '心理', '认知', '行为科学', '情绪', '人格', '精神分析', '弗洛伊德'], 3],
['出版图书', '科普', ['科普', '物理学', '宇宙', '天文', '生物学', '进化论', '科学史', '相对论', '量子', '霍金'], 3],
['出版图书', '传记', ['传记', '自传', '回忆录', '生平', '人物传'], 3],
['出版图书', '工具书', ['工具书', '手册', '指南', '教程', '编程', '计算机', '英语学习', '词典', '菜谱', '健身'], 3],
['出版图书', '社科', ['社会学', '政治', '哲学', '宗教', '文化研究', '人类学', '法律', '军事'], 3],
['出版图书', '历史', ['中国历史', '世界史', '历史学', '朝代', '近代史', '古代史', '通史', '史记', '资治通鉴'], 3],
['出版图书', '文学', ['文学', '名著', '散文', '诗歌', '诗集', '短篇小说集', '长篇小说', '诺贝尔文学', '世界名著', '中国文学'], 3],
];

const WEB_HINTS = ['网络小说', '连载', '起点中文网', '晋江', '纵横中文网', '番茄小说', '七猫', '完本', '全本小说', '网文'];
const PUB_HINTS = ['出版社', '出版', 'isbn', '译者', '丛书', '修订版', '第1版', '第一版'];

export function classifyBook({ title = '', author = '', description = '', subjects = [], filename = ''} = {}) {
const subj = (subjects || []).join(' ');
const text = `${subj} ${description} ${title} ${filename}`.toLowerCase();
// epub subject 精确命中分类名
for (const [top, subs] of Object.entries(CATEGORIES)) {
for (const sub of subs) {
if (sub!== '其他' && subj.includes(sub) && subj.includes(top === '网络小说'? '网络': '出版')) {
return { top, sub, confidence: 0.95, reason: `书籍分类：${subj}`};
}
}
}
let best = null;
for (const [top, sub, words, w] of RULES) {
let score = 0; const hit = [];
for (const word of words) {
if (subj.includes(word)) { score += w + 2; hit.push(word);}
else if (text.includes(word.toLowerCase())) { score += w; hit.push(word);}
}
if (score && (!best || score > best.score)) best = { top, sub, score, hit};
}
const webHint = WEB_HINTS.some(h => text.includes(h));
const pubHint = PUB_HINTS.some(h => text.includes(h));
if (best && best.score >= 3) {
// 历史两边都有：靠网文/出版线索纠偏
if (best.sub === '历史' && webHint &&!pubHint) best.top = '网络小说';
if (best.sub === '历史' && pubHint &&!webHint) best.top = '出版图书';
return { top: best.top, sub: best.sub, confidence: Math.min(0.9, 0.55 + best.score * 0.07), reason: `命中：${best.hit.join('、')}`};
}
if (webHint) return { top: '网络小说', sub: '其他', confidence: 0.6, reason: '有网络小说线索'};
if (pubHint) return { top: '出版图书', sub: '其他', confidence: 0.6, reason: '有出版信息'};
return { top: '待确认', sub: '', confidence: 0, reason: '没认出来，待确认'};
}

export function parseFilename(name = '') {
let base = name.replace(/\.(epub|txt|pdf)$/i, '').trim();
  base = base.replace(/[\[\u3010(\uff08][^\]\u3011)\uff09]*(全本|完本|精校|校对|完结|txt|epub|pdf)[^\]\u3011)\uff09]*[\]\u3011)\uff09]/gi, '').trim();
let title = base, author = '';
let m;
if ((m = base.match(/《([^》]+)》\s*(?:作者[:：]?\s*)?([^\s\-—_，,]+)?/))) { title = m[1]; author = (m[2] || '').replace(/^作者[:：]?/, '');}
  else if ((m = base.match(/^[\[\u3010]([^\]\u3011]+)[\]\u3011]\s*(.+)$/))) { author = m[1]; title = m[2]; }
else if ((m = base.match(/^(.+?)\s*[-—_]\s*([^-—_]+)$/))) { title = m[1]; author = m[2];}
else if ((m = base.match(/^(.+?)[（(]([^)）]+)[)）]$/))) { title = m[1]; author = m[2];}
else if ((m = base.match(/^(.+?)\s+作者[:：]?\s*(.+)$/))) { title = m[1]; author = m[2];}
title = title.replace(/^(全本|完本)[·\s]*/, '').trim();
author = (author || '').replace(/^(作者|著)[:：]?\s*/, '').replace(/(著|作品)$/, '').trim();
if (author.length > 20) author = '';
return { title: title || base, author};
}

export function normKey(title = '', author = '') {
const n = s => s.toLowerCase().replace(/[\s《》〈〉\[\]()（）·・:：,，.。!！?？'"“”‘’\-—_]/g, '');
return `${n(title)}|${n(author)}`;
}

// 常用字拼音首字母（兜底；前端另加载 pinyin-pro 时用完整拼音）
const PY = '啊a爱a安a暗a八b白b百b班b半b帮b包b宝b北b备b本b比b边b变b表b别b冰b病b波b不b步b部b才c财c参c残c藏c草c层c茶c产c长c常c场c唱c超c朝c潮c车c沉c陈c成c城c程c吃c池c迟c重c抽c出c初c除c楚c传c船c窗c创c春c纯c词c此c从c村c存c错c大d带d代d单d但d当d党d刀d导d到d道d得d的d登d等d低d敌d地d第d点d电d店d调d跌d丁d定d东d懂d动d都d斗d读d独d度d短d断d对d队d多d夺d儿e而e二e发f法f反f方f房f放f飞f非f分f风f封f峰f佛f否f夫f服f福f府f父f复f富f该g改g干g敢g刚g港g高g搞g哥g歌g格g个g各g给g根g更g工g公g功g攻g宫g共g古g谷g股g故g顾g关g官g管g光g广g归g鬼g国g果g过g海h含h寒h汉h行h航h好h号h合h何h和h河h黑h很h红h后h厚h呼h湖h虎h互h户h花h华h化h画h话h怀h坏h欢h环h黄h回h会h活h火h或h货h机j鸡j积j基j极j集j几j己j记j纪j技j际j加j家j假j价j驾j尖j间j简j见j建j剑j江j将j讲j交j角j叫j教j接j节j杰j结j姐j解j介j今j金j仅j紧j进j近j京j经j惊j精j景j警j静j境j九j久j酒j旧j就j居j局j举j句j具j剧j决j绝j军j君j开k看k康k考k科k可k克k客k空k口k苦k库k快k宽k狂k矿k亏k昆k拉l来l兰l蓝l浪l劳l老l乐l雷l类l冷l离l李l里l理l力l历l立l丽l利l连l联l练l恋l良l凉l两l亮l量l了l列l烈l林l临l灵l岭l领l令l刘l流l六l龙l楼l路l绿l乱l论l落l妈m马m买m卖m满m慢m忙m猫m毛m冒m没m每m美m门m梦m迷m米m密m面m民m名m明m命m模m磨m末m莫m墨m某m母m木m目m拿n哪n那n奶n男n南n难n脑n内n能n你n年n念n娘n鸟n您n宁n牛n农n怒n女n暖n诺n欧o偶o怕p排p牌p派p盘p判p旁p跑p配p朋p批p皮p片p票p品p平p破p普p七q期q齐q奇q骑q棋q旗q起q气q千q前q钱q强q桥q巧q切q亲q秦q青q轻q清q情q请q庆q秋q求q区q取q去q全q泉q确q群q然r让r热r人r忍r认r任r日r容r荣r肉r如r入r软r锐r若r三s散s桑s色s森s沙s杀s山s闪s商s上s少s绍s社s射s神s生s声s胜s圣s师s诗s十s石s时s实s识s史s使s始s世s市s式s事s试s视s是s适s室s收s手s首s受s寿s书s输s熟s属s术s树s数s双s水s睡s顺s说s思s死s四s松s送s苏s俗s速s算s随s岁s孙s所s索s他t她t它t塔t台t太t态t谈t弹t唐t堂t逃t讨t特t疼t提t题t体t天t田t条t跳t铁t听t停t通t同t统t痛t头t投t透t图t土t团t推t退t吞t托t脱t外w完w玩w晚w万w王w网w忘w望w危w威w微w为w围w伟w尾w未w位w味w温w文w问w我w无w五w武w物w雾w西x希x息x习x席x洗x喜x戏x系x下x夏x先x仙x显x险x现x线x限x乡x相x香x想x向x项x象x消x小x晓x笑x效x些x协x写x血x心x新x信x星x行x形x型x性x姓x幸x雄x休x修x秀x虚x许x序x续x宣x玄x选x学x雪x寻x训x压y牙y言y严y研y盐y眼y演y央y杨y洋y养y样y药y要y也y业y夜y一y医y依y衣y移y疑y乙y已y以y义y艺y议y异y意y因y阴y音y银y引y印y英y迎y营y影y应y硬y永y勇y用y优y忧y幽y由y邮y油y游y友y有y又y右y于y余y鱼y娱y与y宇y羽y雨y语y玉y育y预y欲y遇y元y园y原y源y远y院y愿y约y月y岳y越y云y运y杂z灾z再z在z暂z赞z脏z早z造z则z择z泽z怎z增z赠z渣z扎z炸z摘z宅z窄z债z占z战z站z张z章z长z掌z账z招z找z照z赵z折z者z这z真z针z诊z镇z争z征z挣z整z正z证z政z之z支z知z织z直z值z职z植z止z指z只z纸z志z治z致z智z置z中z终z钟z种z重z周z洲z州z轴z宙z皱z朱z珠z猪z竹z主z煮z属z住z注z驻z柱z祝z著z抓z专z转z装z壮z追z准z桌z资z子z字z自z宗z综z总z走z奏z租z足z族z祖z钻z最z罪z醉z尊z昨z左z作z坐z座z做z';
const PYMAP = {};
for (let i = 0; i < PY.length; i += 2) PYMAP[PY[i]] = PY[i + 1];
export function pinyinInitials(text = '') {
let out = '';
for (const ch of text.toLowerCase()) {
if (/[a-z0-9]/.test(ch)) out += ch;
else if (PYMAP[ch]) out += PYMAP[ch];
}
return out;
}
