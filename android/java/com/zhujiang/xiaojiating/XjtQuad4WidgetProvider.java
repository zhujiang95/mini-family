package com.zhujiang.xiaojiating;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.StrikethroughSpan;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 四象限 2×2 交互小组件（2.1.3 起唯一保留的桌面组件，且支持桌面直操作）：
 * 标题栏「📋四象限」+ ＋（桌面快捷新增弹窗）/⟳（wt=refresh 静默刷新快照，兜底系统刷新延迟）/⚙
 * （wt=quadcfg 组件设置，进 APP）；
 * 2×2 宫格四色格底（亮/暗两套 drawable），每格=格头(Ⅰ..Ⅳ+象限名+计数，点击 wt=quad)
 * + 4 槽位(复选框 ◯/✓ + 标题单行省略 + 时间行「每天 今天 09:49-10:00」单行省略)
 * +「更多 N 项 ›」(过滤后总数 > 显示数时) + 空态「暂无事项」/停用象限「已停用」。
 * 数据：quad[]（名称/色/启停/计数，按 quadTitles.sort 排序后的 2×2 位置序）+ wQuad4.{q0..q3}
 * （条目 id/text/done/time，JS 已按 cfg.quad 过滤排序截断）+ wQuad4N（各位置过滤后总数，供「更多」）。
 * 桌面直操作（不进 APP）：
 *   复选框 → 广播 ACTION_TOGGLE → 翻转 widget_data.json 快照 done（立即删除线）+
 *   追加 widget_ops.json 操作队列，APP 打开时由 widget-bridge.js 回放进 localStorage；
 *   ＋ → QuadQuickAddActivity 半透明弹窗内新增，同样落快照与队列。
 * 点击区域 view 级隔离：标题/时间→按 cfg.quad.click（detail=openitem 详情编辑 / quad=四象限页）；
 * 已完成标题删除线置灰（Spannable 跨进程保留）。
 * 尺寸适配 onAppWidgetOptionsChanged：宽 <310dp 每格 1 条、<430dp 2 条、否则按配置(≤4)；
 * 高度不足时同步压缩条数（时间行随条数隐藏）。
 */
public class XjtQuad4WidgetProvider extends AppWidgetProvider {

    /** 每格条目槽位数（与布局 wq4_r{c}{s} 对应） */
    private static final int MAX_SLOTS = 4;

    /** 复选框桌面直完成的自定义广播 action（onReceive 处理，不经 APP 界面） */
    public static final String ACTION_TOGGLE = "com.zhujiang.xiaojiating.action.WQ4_TOGGLE";

    /** 按钮requestCode 序号：0=标题 2=＋ 3=⟳ 4=⚙（1 为 ⏰ 按钮退役后的空位，保留原编码间距） */
    private static final int BTN_TITLE = 0;
    private static final int BTN_ADD = 2;
    private static final int BTN_REFRESH = 3;
    private static final int BTN_CFG = 4;

    /** quad 数组缺失时的象限名/序号兜底 */
    private static final String[] QUAD_NAMES = {"重要且紧急", "重要不紧急", "紧急不重要", "不紧急不重要"};
    private static final String[] QUAD_NUMS = {"Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ"};

    /** 格头默认标题色（亮/暗各 4 色，与格底呼应；quad[i].color 自定义时覆盖标题色） */
    private static final int[] HEAD_LIGHT = {0xFFC05A4A, 0xFFA87F35, 0xFF4A6FA5, 0xFF4E8A66};
    private static final int[] HEAD_DARK = {0xFFE89A8A, 0xFFD8B878, 0xFF9AB4D8, 0xFF8CC4A4};

    private static final int[] CELL_IDS = {R.id.wq4_cell0, R.id.wq4_cell1, R.id.wq4_cell2, R.id.wq4_cell3};
    private static final int[] HEAD_IDS = {R.id.wq4_h0, R.id.wq4_h1, R.id.wq4_h2, R.id.wq4_h3};
    private static final int[] COUNT_IDS = {R.id.wq4_n0, R.id.wq4_n1, R.id.wq4_n2, R.id.wq4_n3};
    private static final int[] MORE_IDS = {R.id.wq4_more0, R.id.wq4_more1, R.id.wq4_more2, R.id.wq4_more3};
    private static final int[] EMPTY_IDS = {R.id.wq4_e0, R.id.wq4_e1, R.id.wq4_e2, R.id.wq4_e3};
    private static final int[][] CELL_BG = {
            {R.drawable.widget_q4_c0, R.drawable.widget_q4_c0_dark},
            {R.drawable.widget_q4_c1, R.drawable.widget_q4_c1_dark},
            {R.drawable.widget_q4_c2, R.drawable.widget_q4_c2_dark},
            {R.drawable.widget_q4_c3, R.drawable.widget_q4_c3_dark}
    };

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int id : appWidgetIds) {
            manager.updateAppWidget(id, buildViews(context, id, null));
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager,
                                          int appWidgetId, Bundle newOptions) {
        // 桌面拖拽/缩放时按新尺寸重新分档（每格条数与时间行）
        manager.updateAppWidget(appWidgetId, buildViews(context, appWidgetId, newOptions));
    }

    @Override
    public void onEnabled(Context context) {
        pushUpdate(context);
    }

    /**
     * 桌面直完成广播（ACTION_TOGGLE，extra tid）：翻转渲染快照该条目的 done（组件立即显示
     * 删除线/取消），并追加操作队列待 APP 打开时回放进 localStorage。重复事项只标完成，
     * 下一次执行日的生成留给 APP 回放（store.itemToggle 逻辑）。
     */
    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent); // APPWIDGET_UPDATE 等系统 action 交回默认处理
        if (!ACTION_TOGGLE.equals(intent.getAction())) return;
        String tid = intent.getStringExtra("tid");
        if (XjtWidgetUtil.toggleSnapshotDone(context, tid)) {
            JSONObject op = new JSONObject();
            try {
                // done 取快照翻转后的目标态（toggleSnapshotDone 已翻过，从快照读回）
                JSONObject data = XjtWidgetUtil.readData(context);
                boolean done = false;
                if (data != null) {
                    JSONObject w4 = data.optJSONObject("wQuad4");
                    outer:
                    for (String q : new String[]{"q0", "q1", "q2", "q3"}) {
                        JSONArray rows = w4 == null ? null : w4.optJSONArray(q);
                        for (int i = 0; rows != null && i < rows.length(); i++) {
                            JSONObject e = rows.optJSONObject(i);
                            if (e != null && tid.equals(e.optString("id", ""))) {
                                done = e.optBoolean("done", false);
                                break outer;
                            }
                        }
                    }
                }
                op.put("op", "toggle");
                op.put("tid", tid);
                op.put("done", done);
                op.put("ts", System.currentTimeMillis());
            } catch (Exception ignored) {
                // 队列条目组装失败：快照已翻转（桌面显示正确），仅 APP 端少回放一次
            }
            XjtWidgetUtil.appendOp(context, op);
            pushUpdate(context);
        }
    }

    /** 全量刷新全部实例（requestCode 含 widgetId，需逐实例组装） */
    public static void pushUpdate(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, XjtQuad4WidgetProvider.class));
        for (int id : ids) {
            manager.updateAppWidget(id, buildViews(context, id, null));
        }
    }

    /** ＋ 按钮：打开桌面快捷新增弹窗（QuadQuickAddActivity 半透明浮层，不进 APP） */
    static PendingIntent openQuickAdd(Context context, int requestCode) {
        Intent i = new Intent(context, QuadQuickAddActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_HISTORY);
        return PendingIntent.getActivity(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** 复选框：桌面直完成广播（onReceive 翻快照+落队列，不跳 APP） */
    static PendingIntent togglePendingIntent(Context context, String tid, int requestCode) {
        Intent i = new Intent(ACTION_TOGGLE);
        i.setComponent(new ComponentName(context, XjtQuad4WidgetProvider.class));
        i.putExtra("tid", tid);
        return PendingIntent.getBroadcast(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** 组装单实例视图 */
    static RemoteViews buildViews(Context context, int appWidgetId, Bundle opts) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quad4_layout);

        JSONObject data = XjtWidgetUtil.readData(context);
        boolean night = XjtWidgetUtil.isNight(context);
        XjtWidgetUtil.applyBg(views, R.id.wq4_root, night, XjtWidgetUtil.optOpacity(data, "quad"));

        // 标题栏：标题→四象限页；＋→桌面快捷新增弹窗；⟳→静默刷新快照兜底；⚙→组件设置（进 APP）
        views.setOnClickPendingIntent(R.id.wq4_title, XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=quad", XjtWidgetUtil.reqBtn(appWidgetId, BTN_TITLE)));
        views.setOnClickPendingIntent(R.id.wq4_add, openQuickAdd(context,
                XjtWidgetUtil.reqBtn(appWidgetId, BTN_ADD)));
        views.setOnClickPendingIntent(R.id.wq4_refresh, XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=refresh", XjtWidgetUtil.reqBtn(appWidgetId, BTN_REFRESH)));
        views.setOnClickPendingIntent(R.id.wq4_cfg, XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=quadcfg", XjtWidgetUtil.reqBtn(appWidgetId, BTN_CFG)));
        views.setTextColor(R.id.wq4_title, XjtWidgetUtil.colorTitle(night));
        views.setTextColor(R.id.wq4_add, XjtWidgetUtil.colorAccent(night));
        views.setTextColor(R.id.wq4_refresh, XjtWidgetUtil.colorAccent(night));
        views.setTextColor(R.id.wq4_cfg, XjtWidgetUtil.colorAccent(night));

        if (data == null) {
            for (int c = 0; c < 4; c++) {
                views.setInt(CELL_IDS[c], "setBackgroundResource", CELL_BG[c][night ? 1 : 0]);
                renderCellShell(views, c, night, QUAD_NUMS[c] + " " + QUAD_NAMES[c], 0, XjtWidgetUtil.PLACEHOLDER);
            }
            return views;
        }

        // 配置：行点击行为（detail=条目详情 / quad=四象限页）、每格条数上限、时间行
        JSONObject cfgO = null;
        JSONObject cfgRoot = data.optJSONObject("cfg");
        if (cfgRoot != null) cfgO = cfgRoot.optJSONObject("quad");
        boolean clickQuad = cfgO != null && "quad".equals(cfgO.optString("click", "detail"));
        boolean showTime = cfgO == null || cfgO.optBoolean("showTime", true);
        int cfgCount = cfgO == null ? 3 : cfgO.optInt("count", 3);
        if (cfgCount < 1) cfgCount = 3;
        if (cfgCount > MAX_SLOTS) cfgCount = MAX_SLOTS;

        JSONArray quad = data.optJSONArray("quad");
        JSONObject w4 = data.optJSONObject("wQuad4");
        JSONObject n4 = data.optJSONObject("wQuad4N");
        SizeFit fit = sizeFit(context, appWidgetId, opts, cfgCount, showTime);

        for (int c = 0; c < 4; c++) {
            String name = QUAD_NAMES[c];
            String colorHex = "";
            int on = 1;
            int n = 0;
            JSONObject qo = quad == null ? null : (c < quad.length() ? quad.optJSONObject(c) : null);
            if (qo != null) {
                name = qo.optString("name", name);
                colorHex = qo.optString("color", "");
                on = qo.optInt("on", 1);
                n = qo.optInt("n", 0);
            }
            int headColor = parseHex(colorHex, (night ? HEAD_DARK : HEAD_LIGHT)[c]);
            views.setInt(CELL_IDS[c], "setBackgroundResource", CELL_BG[c][night ? 1 : 0]);

            JSONArray rows = w4 == null ? null : w4.optJSONArray("q" + c);
            int total = n4 == null ? n : n4.optInt("q" + c, n);

            if (on == 0) {
                renderCellShell(views, c, night, QUAD_NUMS[c] + " " + name, n, "已停用");
                continue;
            }
            renderCellRows(context, views, c, night, QUAD_NUMS[c] + " " + name, headColor,
                    total, rows, fit, clickQuad, appWidgetId);
        }
        return views;
    }

    /** 单格骨架（无数据/停用态）：格头 + 空态文案，隐藏全部行与「更多」 */
    private static void renderCellShell(RemoteViews views, int c, boolean night,
                                        String headText, int n, String emptyText) {
        views.setTextViewText(HEAD_IDS[c], headText);
        views.setTextColor(HEAD_IDS[c], XjtWidgetUtil.colorTitle(night));
        views.setTextViewText(COUNT_IDS[c], String.valueOf(n));
        views.setTextColor(COUNT_IDS[c], XjtWidgetUtil.colorSecondary(night));
        views.setViewVisibility(MORE_IDS[c], View.GONE);
        views.setViewVisibility(EMPTY_IDS[c], View.VISIBLE);
        views.setTextViewText(EMPTY_IDS[c], emptyText);
        views.setTextColor(EMPTY_IDS[c], XjtWidgetUtil.colorSecondary(night));
    }

    /** 正常渲染单格：格头（点击→四象限页）+ 槽位行 + 「更多」+ 空态 */
    private static void renderCellRows(Context context, RemoteViews views, int c, boolean night,
                                       String headText, int headColor, int total, JSONArray rows,
                                       SizeFit fit, boolean clickQuad, int appWidgetId) {
        views.setTextViewText(HEAD_IDS[c], headText);
        views.setTextColor(HEAD_IDS[c], headColor);
        views.setTextViewText(COUNT_IDS[c], String.valueOf(total));
        views.setTextColor(COUNT_IDS[c], XjtWidgetUtil.colorSecondary(night));
        views.setOnClickPendingIntent(HEAD_IDS[c], XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=quad", XjtWidgetUtil.reqRow(appWidgetId, c * 7 + 6)));

        int shown = 0;
        for (int s = 0; s < MAX_SLOTS; s++) {
            int rowId = rowIds[c][s], cbId = cbIds[c][s], tId = tIds[c][s], mId = mIds[c][s];
            JSONObject e = (rows != null && s < fit.perQuad && s < rows.length())
                    ? rows.optJSONObject(s) : null;
            if (e == null || e.optString("text", "").isEmpty()) {
                views.setViewVisibility(rowId, View.GONE);
                views.setViewVisibility(mId, View.GONE);
                continue;
            }
            boolean done = e.optBoolean("done", false);
            views.setTextViewText(cbId, done ? "✓" : "○");
            views.setTextColor(cbId, done ? XjtWidgetUtil.colorSecondary(night) : headColor);
            CharSequence title = e.optString("text", "");
            if (done) {
                SpannableString ss = new SpannableString(title);
                ss.setSpan(new StrikethroughSpan(), 0, ss.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                title = ss;
            }
            views.setTextViewText(tId, title);
            views.setTextColor(tId, done ? XjtWidgetUtil.colorSecondary(night) : XjtWidgetUtil.colorBody(night));
            views.setViewVisibility(rowId, View.VISIBLE);
            shown++;
            // 复选框桌面直完成（不触发详情跳转、不进 APP）；标题/时间按配置进详情或四象限页
            String tid = e.optString("id", "");
            views.setOnClickPendingIntent(cbId, togglePendingIntent(context, tid,
                    XjtWidgetUtil.reqRow(appWidgetId, c * 7 + s * 2)));
            views.setOnClickPendingIntent(tId, XjtWidgetUtil.openMain(context,
                    XjtWidgetUtil.MOD_MEMO,
                    clickQuad ? "wt=quad" : ("wt=openitem&tid=" + tid),
                    XjtWidgetUtil.reqRow(appWidgetId, c * 7 + s * 2 + 1)));
            String time = e.optString("time", "");
            if (fit.showTime && !time.isEmpty()) {
                views.setTextViewText(mId, time);
                views.setTextColor(mId, XjtWidgetUtil.colorSecondary(night));
                views.setViewVisibility(mId, View.VISIBLE);
                views.setOnClickPendingIntent(mId, XjtWidgetUtil.openMain(context,
                        XjtWidgetUtil.MOD_MEMO,
                        clickQuad ? "wt=quad" : ("wt=openitem&tid=" + tid),
                        XjtWidgetUtil.reqRow(appWidgetId, c * 7 + s * 2 + 1)));
            } else {
                views.setViewVisibility(mId, View.GONE);
            }
        }
        // 「更多 N 项 ›」：过滤后总数 > 已显示条数时出现（点击进四象限页）
        if (total > shown) {
            views.setTextViewText(MORE_IDS[c], "更多 " + (total - shown) + " 项 ›");
            views.setTextColor(MORE_IDS[c], headColor);
            views.setViewVisibility(MORE_IDS[c], View.VISIBLE);
            views.setOnClickPendingIntent(MORE_IDS[c], XjtWidgetUtil.openMain(context,
                    XjtWidgetUtil.MOD_MEMO, "wt=quad", XjtWidgetUtil.reqRow(appWidgetId, c * 7 + 6)));
            views.setViewVisibility(EMPTY_IDS[c], View.GONE);
        } else if (shown == 0) {
            views.setViewVisibility(MORE_IDS[c], View.GONE);
            views.setViewVisibility(EMPTY_IDS[c], View.VISIBLE);
            views.setTextViewText(EMPTY_IDS[c], "暂无事项");
            views.setTextColor(EMPTY_IDS[c], XjtWidgetUtil.colorSecondary(night));
        } else {
            views.setViewVisibility(MORE_IDS[c], View.GONE);
            views.setViewVisibility(EMPTY_IDS[c], View.GONE);
        }
    }

    /** 槽位 view id 表：行/复选框/标题/时间 × 4 格 × 4 槽 */
    private static final int[][] rowIds = {
            {R.id.wq4_r00, R.id.wq4_r01, R.id.wq4_r02, R.id.wq4_r03},
            {R.id.wq4_r10, R.id.wq4_r11, R.id.wq4_r12, R.id.wq4_r13},
            {R.id.wq4_r20, R.id.wq4_r21, R.id.wq4_r22, R.id.wq4_r23},
            {R.id.wq4_r30, R.id.wq4_r31, R.id.wq4_r32, R.id.wq4_r33}
    };
    private static final int[][] cbIds = {
            {R.id.wq4_cb00, R.id.wq4_cb01, R.id.wq4_cb02, R.id.wq4_cb03},
            {R.id.wq4_cb10, R.id.wq4_cb11, R.id.wq4_cb12, R.id.wq4_cb13},
            {R.id.wq4_cb20, R.id.wq4_cb21, R.id.wq4_cb22, R.id.wq4_cb23},
            {R.id.wq4_cb30, R.id.wq4_cb31, R.id.wq4_cb32, R.id.wq4_cb33}
    };
    private static final int[][] tIds = {
            {R.id.wq4_t00, R.id.wq4_t01, R.id.wq4_t02, R.id.wq4_t03},
            {R.id.wq4_t10, R.id.wq4_t11, R.id.wq4_t12, R.id.wq4_t13},
            {R.id.wq4_t20, R.id.wq4_t21, R.id.wq4_t22, R.id.wq4_t23},
            {R.id.wq4_t30, R.id.wq4_t31, R.id.wq4_t32, R.id.wq4_t33}
    };
    private static final int[][] mIds = {
            {R.id.wq4_m00, R.id.wq4_m01, R.id.wq4_m02, R.id.wq4_m03},
            {R.id.wq4_m10, R.id.wq4_m11, R.id.wq4_m12, R.id.wq4_m13},
            {R.id.wq4_m20, R.id.wq4_m21, R.id.wq4_m22, R.id.wq4_m23},
            {R.id.wq4_m30, R.id.wq4_m31, R.id.wq4_m32, R.id.wq4_m33}
    };

    /** 尺寸分档：宽度决定每格条数（<310dp→1、<430dp→2、否则按配置≤4），高度不足压缩并隐藏时间行 */
    private static SizeFit sizeFit(Context context, int appWidgetId, Bundle opts, int cfgCount, boolean cfgShowTime) {
        int w = 0, h = 0;
        Bundle o = opts != null ? opts : AppWidgetManager.getInstance(context).getAppWidgetOptions(appWidgetId);
        if (o != null) {
            w = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
            h = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
        }
        int perQuad = Math.max(1, Math.min(cfgCount, MAX_SLOTS));
        if (w > 0) {
            if (w < 310) perQuad = Math.min(perQuad, 1);
            else if (w < 430) perQuad = Math.min(perQuad, 2);
        }
        boolean showTime = cfgShowTime;
        if (h > 0 && h < 300) {
            // 矮组件：时间行藏不住，压缩条数并隐藏时间行
            showTime = false;
            perQuad = Math.min(perQuad, h < 200 ? 1 : 2);
        } else if (h > 0 && h < 330) {
            // 高度只够 3 条（含时间行）：第 4 条让位，防裁切
            perQuad = Math.min(perQuad, 3);
        }
        return new SizeFit(perQuad, showTime);
    }

    private static int parseHex(String hex, int fallback) {
        try {
            if (hex == null || !hex.matches("#[0-9a-fA-F]{6}")) return fallback;
            return Color.parseColor(hex);
        } catch (Exception e) {
            return fallback;
        }
    }

    /** 尺寸分档结果 */
    private static class SizeFit {
        final int perQuad;
        final boolean showTime;

        SizeFit(int perQuad, boolean showTime) {
            this.perQuad = perQuad;
            this.showTime = showTime;
        }
    }
}
