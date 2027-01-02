package com.zhujiang.xiaojiating;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;

/**
 * 小组件共用静态工具（2.1.3 起桌面仅四象限组件）：深浅色主题、快照读写、深链 PendingIntent、
 * 桌面直操作支撑——saveData（JS/弹窗共用写快照+刷新）、
 * widget_ops.json 操作队列（桌面勾选/新增落队列，APP 打开时经 widget-bridge.js 回放）。
 */
public final class XjtWidgetUtil {

    private XjtWidgetUtil() {}

    /** JS 桥写入的数据文件（与 MainActivity.saveWidgetData 约定一致） */
    public static final String DATA_FILE = "widget_data.json";

    /** 桌面直操作队列文件（toggle/add 落队列，memo-todo 模块页打开时回放进 localStorage 后清空） */
    public static final String OPS_FILE = "widget_ops.json";
    /** 队列上限：超出丢最旧的（APP 长期未打开的极端兜底，正常远小于此） */
    private static final int OPS_MAX = 50;

    /** 无缓存数据（文件缺失/坏 JSON）时的占位提示 */
    public static final String PLACEHOLDER = "打开「小家庭」同步数据";

    /** 深链目标模块目录名（与 assets/www/modules 一致） */
    public static final String MOD_MEMO = "memo-todo";

    // ---------- 深浅色主题（req9.1）：8 档背景 + 4 类主题色 ----------

    /**
     * 当前是否深色（暗夜）模式（v2.8.0：跟随 APP 内手动浅/深/跟随系统设置）。
     * 小组件无法用 values-night 资源目录（RemoteViews 渲染由宿主桌面完成），
     * 优先读 theme.js 经 AndroidBridge.setThemeMode 写入的 xj_prefs/theme_mode：
     * dark=true / light=false / auto 或缺失 → 回退系统 uiMode。
     */
    public static boolean isNight(Context context) {
        String mode = "";
        try {
            mode = context.getSharedPreferences("xj_prefs", Context.MODE_PRIVATE)
                    .getString("theme_mode", "");
        } catch (Exception ignored) { /* 读取异常回退系统 */ }
        if ("dark".equals(mode)) return true;
        if ("light".equals(mode)) return false;
        int ui = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return ui == Configuration.UI_MODE_NIGHT_YES;
    }

    /**
     * 给根容器换背景（req9.1）：按 深浅色 × 透明度档位 从 8 个背景 drawable 里选。
     * opacity: 1=最透(15%) 2=45% 3=70% 4=不透明；越界一律回落 70% 档（与 cfg 缺省一致）。
     */
    public static void applyBg(RemoteViews views, int rootId, boolean night, int opacity) {
        if (opacity < 1 || opacity > 4) opacity = 3;
        int res;
        if (night) {
            if (opacity == 1) res = R.drawable.widget_bg_dark_15;
            else if (opacity == 2) res = R.drawable.widget_bg_dark_45;
            else if (opacity == 4) res = R.drawable.widget_bg_dark_100;
            else res = R.drawable.widget_bg_dark_70;
        } else {
            if (opacity == 1) res = R.drawable.widget_bg_light_15;
            else if (opacity == 2) res = R.drawable.widget_bg_light_45;
            else if (opacity == 4) res = R.drawable.widget_bg_light_100;
            else res = R.drawable.widget_bg_light_70;
        }
        views.setInt(rootId, "setBackgroundResource", res);
    }

    /** 标题色：亮 #3A3630 / 暗 #E8E4DC */
    public static int colorTitle(boolean night) { return night ? 0xFFE8E4DC : 0xFF3A3630; }

    /** 正文色：亮 #5A544A / 暗 #D5D0C6 */
    public static int colorBody(boolean night) { return night ? 0xFFD5D0C6 : 0xFF5A544A; }

    /** 次要色（时间/空态/占位）：亮 #8A8276 / 暗 #9A938A */
    public static int colorSecondary(boolean night) { return night ? 0xFF9A938A : 0xFF8A8276; }

    /** 强调色（＋/⚙ 等操作入口）：亮 #C05A3A / 暗 #E08A6A */
    public static int colorAccent(boolean night) { return night ? 0xFFE08A6A : 0xFFC05A3A; }

    // ---------- 过期现算（v2.6.6）：刷新按钮/系统定时重绘时不再依赖 APP 重推快照 ----------

    /** 今天 YYYY-MM-DD（本地时区） */
    public static String todayStr() {
        java.util.Calendar c = java.util.Calendar.getInstance();
        return String.format("%04d-%02d-%02d", c.get(java.util.Calendar.YEAR),
                c.get(java.util.Calendar.MONTH) + 1, c.get(java.util.Calendar.DAY_OF_MONTH));
    }

    /** 当前 HH:MM（本地时区） */
    public static String nowHHMM() {
        java.util.Calendar c = java.util.Calendar.getInstance();
        return String.format("%02d:%02d",
                c.get(java.util.Calendar.HOUR_OF_DAY), c.get(java.util.Calendar.MINUTE));
    }

    /**
     * 四象限行过期判定（v2.9.0 周期口径，与 memo-todo MT.remindState / widget-data.js overdueOf 同口径，改动三处同步）：
     * 调用方先判 done；判定标准：未完成 + 当前时间已超过提醒时间 = 过期。
     * 快照行带原始字段 due/tmode/st/ovDue 时现算——时间推移后旧快照也能红对
     * （⟳ 刷新/系统 30 分钟 update 重绘时 APP 可能不在场，静态 ov 布尔会过时）：
     *   · ovDue（v2.9.0 新增，JS 端已按重复规则算出「本周期应到期日」）：优先用它替代 due，
     *     这样「每月 28 日 / 每周二 / 每年」循环项在周期内未到该日时不会整月标红（旧快照无此字段走旧逻辑）；
     *   · 有合法 due：due&lt;今天=过期；due&gt;今天=未过期；当天：全天或无时刻=整天不红，否则当前 HH:MM ≥ st 即过期；
     *   · 无 due 但有时间信息（tmode/st，如「每天 09:00」重复项、旧数据仅时刻项）：锚点今天，
     *     非全天且有时刻且已过点=过期；全天/无时刻当天不红；
     *   · 无任何时间字段（旧版快照）回退快照 ov（兼容布尔/数字 1/0/字符串——旧 JS 写数字 1，
     *     Android optBoolean 对数字返回 false，曾导致旧快照永远不标红）。
     */
    public static boolean ovOf(JSONObject e) {
        String due = e.optString("due", "");
        String ovDue = e.optString("ovDue", "");
        if (ovDue.matches("\\d{4}-\\d{2}-\\d{2}")) due = ovDue; // 重复项：用本周期应到期日
        String tmode = e.optString("tmode", "");
        String st = e.optString("st", "");
        boolean stOk = st.matches("\\d{2}:\\d{2}");
        if (!due.matches("\\d{4}-\\d{2}-\\d{2}")) {
            if (tmode.isEmpty() && !stOk) return ovFallback(e);
            due = todayStr(); // 仅时间/重复项：锚点今天
        }
        String today = todayStr();
        int c = due.compareTo(today);
        if (c < 0) return true;
        if (c > 0) return false;
        if ("allday".equals(tmode) || !stOk) return false;
        return nowHHMM().compareTo(st) >= 0;
    }

    /** 旧快照 ov 兜底：兼容 Boolean / 数字 1/0 / 字符串 "1"/"true"（JSON 兼容） */
    private static boolean ovFallback(JSONObject e) {
        Object ov = e.opt("ov");
        if (ov instanceof Boolean) return (Boolean) ov;
        if (ov instanceof Number) return ((Number) ov).intValue() != 0;
        if (ov != null) {
            String s = String.valueOf(ov).trim();
            return "1".equals(s) || "true".equalsIgnoreCase(s);
        }
        return false;
    }

    // ---------- cfg 读取：一律 opt*，缺失/越界兜底，绝不因缺字段崩溃 ----------

    /** 读 cfg.<section>.opacity（1 最透..4 不透明），缺失/越界回落 70% 档=3 */
    public static int optOpacity(JSONObject data, String section) {
        JSONObject cfg = data == null ? null : data.optJSONObject("cfg");
        JSONObject sec = cfg == null ? null : cfg.optJSONObject(section);
        int op = sec == null ? 0 : sec.optInt("opacity", 0);
        return (op >= 1 && op <= 4) ? op : 3;
    }

    // ---------- requestCode：PendingIntent 匹配不看 extras，须全应用唯一 ----------

    /** 行级 requestCode：100000 + appWidgetId*40 + 行号(0..39) */
    public static int reqRow(int appWidgetId, int row) {
        return 100000 + appWidgetId * 40 + row;
    }

    /** 按钮级 requestCode：90000 + appWidgetId*20 + 序号(0..9) */
    public static int reqBtn(int appWidgetId, int idx) {
        return 90000 + appWidgetId * 20 + idx;
    }

    /**
     * 读 files/widget_data.json 并解析为 JSONObject。
     * 容错：文件缺失或 JSON 损坏一律返回 null，由调用方用占位文案兜底。
     */
    public static JSONObject readData(Context context) {
        File f = new File(context.getFilesDir(), DATA_FILE);
        if (!f.exists()) return null;
        try {
            FileInputStream fis = new FileInputStream(f);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            fis.close();
            return new JSONObject(bos.toString("UTF-8"));
        } catch (Exception e) {
            return null;
        }
    }

    // ---------- 桌面直操作（2.1.3）：写快照 / 操作队列 ----------

    /**
     * 写 widget_data.json 并立即刷新四象限组件（MainActivity 桥与桌面弹窗桥共用）。
     * 返回 "ok" 或 "widget保存失败：..."（JS 端提示用，与旧桥返回值一致）。
     */
    public static String saveData(Context context, String json) {
        try {
            FileOutputStream fos = context.openFileOutput(DATA_FILE, Context.MODE_PRIVATE);
            fos.write(json.getBytes("UTF-8"));
            fos.close();
            XjtQuad4WidgetProvider.pushUpdate(context);
            return "ok";
        } catch (Exception e) {
            return "widget保存失败：" + e.getMessage();
        }
    }

    /**
     * 桌面勾选直完成：翻转 widget_data.json 里 wQuad4.q0..q3 中该 tid 的 done（渲染快照即时生效）。
     * cfg.quad.showDone=false（默认隐藏已完成）且翻为已完成时，条目即刻从快照移除：
     * wQuad4 该位置行删除 + wQuad4N[q]/quad[pos].n 计数减一，wQuadList/wTodo 联动处置
     * （对应配置 showDone=false 删行、true 置 done）——已完成不再滞留组件（2026-12-30 需求七①）。
     * 只动渲染快照，localStorage 仍是唯一权威数据源，APP 打开回放 widget_ops.json 后重建。
     * 返回 -1=找不到条目/失败（调用方不落队列不刷新）；0/1=翻转后的 done 态
     * （供操作队列直接记录目标态——条目被移除后无法从快照读回，旧读回法会误记方向）。
     */
    public static int toggleSnapshotDone(Context context, String tid) {
        JSONObject data = readData(context);
        if (data == null || tid == null || tid.isEmpty()) return -1;
        JSONObject w4 = data.optJSONObject("wQuad4");
        if (w4 == null) return -1;
        for (String q : new String[]{"q0", "q1", "q2", "q3"}) {
            JSONArray rows = w4.optJSONArray(q);
            if (rows == null) continue;
            for (int i = 0; i < rows.length(); i++) {
                JSONObject e = rows.optJSONObject(i);
                if (e == null || !tid.equals(e.optString("id", ""))) continue;
                try {
                    boolean done = !e.optBoolean("done", false);
                    e.put("done", done);
                    JSONObject cfgRoot = data.optJSONObject("cfg");
                    JSONObject cfgQ = cfgRoot == null ? null : cfgRoot.optJSONObject("quad");
                    boolean qShowDone = cfgQ != null && cfgQ.optBoolean("showDone", false);
                    if (done && !qShowDone) {
                        rows.remove(i); // 隐藏已完成：勾完即从本象限列表移除
                        JSONObject n4 = data.optJSONObject("wQuad4N");
                        if (n4 != null && n4.has(q)) n4.put(q, Math.max(0, n4.optInt(q, 0) - 1));
                    }
                    if (done) { // 格头计数口径=未完成，无论显隐都减一
                        JSONArray quad = data.optJSONArray("quad");
                        int pos = Integer.parseInt(q.substring(1));
                        if (quad != null && pos < quad.length()) {
                            JSONObject qo = quad.optJSONObject(pos);
                            if (qo != null) qo.put("n", Math.max(0, qo.optInt("n", 0) - 1));
                        }
                    }
                    syncToggleElsewhere(data, tid, done);
                    return "ok".equals(saveData(context, data.toString())) ? (done ? 1 : 0) : -1;
                } catch (Exception ignored) {
                    return -1;
                }
            }
        }
        return -1;
    }

    /** 同一 tid 在清单/旧列表快照中的联动：置 done；对应组件配置 showDone=false 时移除行 */
    private static void syncToggleElsewhere(JSONObject data, String tid, boolean done) throws JSONException {
        JSONObject cfgRoot = data.optJSONObject("cfg");
        JSONObject cfgQ = cfgRoot == null ? null : cfgRoot.optJSONObject("quad");
        boolean qShowDone = cfgQ != null && cfgQ.optBoolean("showDone", false);
        stripOrFlag(data.optJSONArray("wQuadList"), tid, done, qShowDone);
        JSONObject cfgT = cfgRoot == null ? null : cfgRoot.optJSONObject("todo");
        boolean tShowDone = cfgT != null && cfgT.optBoolean("showDone", false);
        stripOrFlag(data.optJSONArray("wTodo"), tid, done, tShowDone);
    }

    /** 逆序遍历行数组：showDone=false 删行，true 原位置置 done（删除线沉底留给下次重建） */
    private static void stripOrFlag(JSONArray rows, String tid, boolean done, boolean showDone)
            throws JSONException {
        if (rows == null) return;
        for (int i = rows.length() - 1; i >= 0; i--) {
            JSONObject e = rows.optJSONObject(i);
            if (e == null || !tid.equals(e.optString("id", ""))) continue;
            if (showDone) e.put("done", done);
            else rows.remove(i);
        }
    }

    /** 读操作队列（JSON 数组字符串；文件缺失/坏 JSON 返回 "[]"） */
    public static String readOps(Context context) {
        File f = new File(context.getFilesDir(), OPS_FILE);
        if (!f.exists()) return "[]";
        try {
            FileInputStream fis = new FileInputStream(f);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            fis.close();
            JSONArray arr = new JSONArray(bos.toString("UTF-8"));
            return arr.toString();
        } catch (Exception e) {
            return "[]";
        }
    }

    /** 追加一条操作到队列（超过上限丢最旧的）；失败静默（队列丢失只影响 APP 端回放，不影响桌面显示） */
    public static void appendOp(Context context, JSONObject op) {
        try {
            JSONArray arr;
            File f = new File(context.getFilesDir(), OPS_FILE);
            if (f.exists()) {
                FileInputStream fis = new FileInputStream(f);
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
                fis.close();
                arr = new JSONArray(bos.toString("UTF-8"));
            } else {
                arr = new JSONArray();
            }
            arr.put(op);
            while (arr.length() > OPS_MAX) arr.remove(0);
            FileOutputStream fos = context.openFileOutput(OPS_FILE, Context.MODE_PRIVATE);
            fos.write(arr.toString().getBytes("UTF-8"));
            fos.close();
        } catch (Exception ignored) {
            // 队列写失败：桌面已显示目标状态，APP 端少回放一条，用户下次在 APP 内可见后可手动修正
        }
    }

    /** 清空操作队列（回放成功后调用）；返回 "ok"/"err:..."（JS 桥返回值） */
    public static String clearOps(Context context) {
        try {
            File f = new File(context.getFilesDir(), OPS_FILE);
            if (f.exists() && !f.delete()) return "err:删除失败";
            return "ok";
        } catch (Exception e) {
            return "err:" + e.getMessage();
        }
    }

    /**
     * 构建「打开主界面并深链到指定模块」的 PendingIntent：
     * open=模块目录名，arg=查询串（无 ?，如 "tab=quad" / "cat=b3" / "open=i12"）。
     * requestCode 必须全应用唯一：PendingIntent 匹配不看 extras，不同目标共用码会互相覆盖。
     */
    public static PendingIntent openMain(Context context, String open, String arg, int requestCode) {
        Intent i = new Intent(context, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (open != null && !open.isEmpty()) {
            i.putExtra("open", open);
            if (arg != null && !arg.isEmpty()) i.putExtra("arg", arg);
        }
        return PendingIntent.getActivity(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
