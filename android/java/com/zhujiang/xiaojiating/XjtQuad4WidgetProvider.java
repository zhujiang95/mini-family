package com.zhujiang.xiaojiating;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.widget.RemoteViews;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 四象限 2×2 交互小组件（2.1.7 起：每格 ListView，事项全部展示，超出在象限内上下滑动）：
 * 标题栏「📋四象限」+ ＋（桌面快捷新增弹窗）/⟳（广播 ACTION_REFRESH 组件内局部刷新）/⚙（wt=quadcfg 组件设置）；
 * 2×2 宫格四色格底，格间留 2dp 十字空隙（亮/暗两套 drawable），每格=格头(Ⅰ..Ⅳ+象限名+计数，
 * 点击 wt=quad) + ListView 条目列表（复选框 ◯/✓ + 标题单行省略 + 时间行）+ 空态（setEmptyView
 * 按列表数量自动显隐：暂无事项/已停用/打开「小家庭」同步数据）。
 * 数据：quad[]（名称/色/启停/计数，按 quadTitles.sort 排序后的 2×2 位置序）+ wQuad4.{q0..q3}
 * （全量条目 id/text/done/time，JS 已按 cfg.quad 过滤排序）+ wQuad4N（各位置过滤后总数，供格头计数）。
 * 列表由 XjtQuad4WidgetService 供数（每格 extra pos=位置序，notifyAppWidgetViewDataChanged 触发重读）。
 * 桌面直操作（不进 APP）：
 *   复选框 → 广播 ACTION_TOGGLE → 翻转 widget_data.json 快照 done（showDone=false 时勾完即从
 *   快照移除，已完成不滞留组件）+ 追加 widget_ops.json 操作队列，APP 打开时由 widget-bridge.js
 *   回放进 localStorage；
 *   ＋ → QuadQuickAddActivity 半透明弹窗内新增，同样落快照与队列。
 * 行标题/时间点击 → 广播 Template（ACTION_TOGGLE）+ fill-in{tid,open=1,toquad} → onReceive
 * startActivity 进 APP（cfg.quad.click：detail=openitem 详情编辑 / quad=四象限页）。
 * 已完成标题删除线置灰（Spannable 跨进程保留）。
 */
public class XjtQuad4WidgetProvider extends AppWidgetProvider {

    /** 复选框桌面直完成/行标题进 APP 共用的自定义广播 action（onReceive 处理，不经 APP 界面） */
    public static final String ACTION_TOGGLE = "com.zhujiang.xiaojiating.action.WQ4_TOGGLE";

    /** ⟳ 刷新按钮广播（v2.8.0 重做）：组件内局部刷新，替代旧 openMain 拉起 APP 的行为。
     *  实际发送 action 为 ACTION_REFRESH + "." + appWidgetId（按实例定位，兼容无后缀的旧广播） */
    public static final String ACTION_REFRESH = "com.zhujiang.xiaojiating.action.WQ4_REFRESH";

    /** 按钮requestCode 序号：0=标题 2=＋ 3=⟳ 4=⚙（1 为 ⏰ 退役空位）；77=列表行广播 Template */
    private static final int BTN_TITLE = 0;
    private static final int BTN_ADD = 2;
    private static final int BTN_REFRESH = 3;
    private static final int BTN_CFG = 4;
    private static final int BTN_ROW_TPL = 77;

    /** quad 数组缺失时的象限名/序号兜底 */
    private static final String[] QUAD_NAMES = {"重要且紧急", "重要不紧急", "紧急不重要", "不紧急不重要"};
    private static final String[] QUAD_NUMS = {"Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ"};

    /** 格头默认标题色（亮/暗各 4 色，与格底呼应；quad[i].color 自定义时覆盖标题色）。
     *  包内可见：XjtQuad4WidgetService 行复选框取同色 */
    static final int[] HEAD_LIGHT = {0xFFC05A4A, 0xFFA87F35, 0xFF4A6FA5, 0xFF4E8A66};
    static final int[] HEAD_DARK = {0xFFE89A8A, 0xFFD8B878, 0xFF9AB4D8, 0xFF8CC4A4};

    private static final int[] CELL_IDS = {R.id.wq4_cell0, R.id.wq4_cell1, R.id.wq4_cell2, R.id.wq4_cell3};
    private static final int[] HEAD_IDS = {R.id.wq4_h0, R.id.wq4_h1, R.id.wq4_h2, R.id.wq4_h3};
    private static final int[] COUNT_IDS = {R.id.wq4_n0, R.id.wq4_n1, R.id.wq4_n2, R.id.wq4_n3};
    private static final int[] LV_IDS = {R.id.wq4_lv0, R.id.wq4_lv1, R.id.wq4_lv2, R.id.wq4_lv3};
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
            pushOne(manager, context, id);
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager,
                                          int appWidgetId, Bundle newOptions) {
        // 桌面拖拽/缩放：ListView 自适应高度，重建视图即可（列表数据照常滚动展示）
        pushOne(manager, context, appWidgetId);
    }

    @Override
    public void onEnabled(Context context) {
        pushUpdate(context);
    }

    /**
     * 桌面行点击广播（ACTION_TOGGLE）：
     * open=1 → 进 APP（MainActivity deep link，cfg.quad.click 决定详情/四象限页，fill-in 带参）；
     * 否则视为复选框桌面直完成：翻转渲染快照该条目的 done（cfg.quad.showDone=false 时勾完即移除
     * 条目，不再滞留删除线），并追加操作队列待 APP 打开时回放进 localStorage。
     * 重复事项只标完成，下一次执行日的生成留给 APP 回放（store.itemToggle 逻辑）。
     */
    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent); // APPWIDGET_UPDATE 等系统 action 交回默认处理
        String act = intent.getAction();
        if (act != null && (ACTION_REFRESH.equals(act) || act.startsWith(ACTION_REFRESH + "."))) {
            // ⟳ 局部刷新（v2.8.0 重做）：不拉起 APP、不打开新页面、不 reload WebView，只刷新被点组件：
            //   1) 按 appWidgetId 定位实例，现读 widget_data.json（无内存缓存）重建视图并按当前
            //      isNight 重绘主题（跟随 APP 手动浅/深/跟随系统设置），notifyAppWidgetViewDataChanged
            //      强制四格 Factory 重读快照、按当前时间现算过期标红；
            //   2) APP 存活且页面就绪时触发页面侧远端对账 + XJWidget.pushNow() 立即重建最新快照
            //      （不防抖，避免广播返回/休眠丢定时器），快照到达后经 saveWidgetData 再自动重绘；
            //   3) 进程不在时仅重绘快照（过期红/主题仍现算），数据新鲜度由「打开 APP / 系统定时 /
            //      数据变更推送」既有通道兜底。
            int id = intent.getIntExtra("appWidgetId", AppWidgetManager.INVALID_APPWIDGET_ID);
            refreshInstance(context, id);
            MainActivity.postJsSync();
            try {
                Toast.makeText(context, "四象限已刷新", Toast.LENGTH_SHORT).show();
            } catch (Exception ignored) {
                // 个别 ROM 后台 Toast 受限时静默：重绘反馈仍在，不影响刷新本身
            }
            return;
        }
        if (!ACTION_TOGGLE.equals(intent.getAction())) return;
        String tid = intent.getStringExtra("tid");
        if (tid != null && intent.getBooleanExtra("open", false)) {
            // 行标题/时间点击：进 APP（用户在桌面点按，广播 PendingIntent 允许拉起 Activity）
            Intent i = new Intent(context, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            i.putExtra("open", XjtWidgetUtil.MOD_MEMO);
            i.putExtra("arg", intent.getBooleanExtra("toquad", false)
                    ? "wt=quad" : ("wt=openitem&tid=" + tid));
            context.startActivity(i);
            return;
        }
        int st = XjtWidgetUtil.toggleSnapshotDone(context, tid);
        if (st >= 0) {
            JSONObject op = new JSONObject();
            try {
                // done 直接取 toggleSnapshotDone 的返回值（目标态）；
                // showDone=false 时条目已从快照移除，读回法会误记方向
                op.put("op", "toggle");
                op.put("tid", tid);
                op.put("done", st == 1);
                op.put("ts", System.currentTimeMillis());
            } catch (Exception ignored) {
                // 队列条目组装失败：快照已翻转（桌面显示正确），仅 APP 端少回放一次
            }
            XjtWidgetUtil.appendOp(context, op);
            pushUpdate(context);
        }
    }

    /** 全量刷新全部实例（requestCode 含 widgetId，需逐实例组装；列表数据同步 notify 重读） */
    public static void pushUpdate(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, XjtQuad4WidgetProvider.class));
        for (int id : ids) {
            pushOne(manager, context, id);
        }
    }

    /**
     * 刷新指定实例（v2.8.0 ⟳ 局部刷新）：id 有效且存在 → 只重建该实例；
     * id 无效/已移除（旧广播无 extra）→ 回退刷新全部实例。不触碰其他页面/交互状态。
     */
    private static void refreshInstance(Context context, int appWidgetId) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, XjtQuad4WidgetProvider.class));
        boolean hit = false;
        for (int id : ids) {
            if (id == appWidgetId) { hit = true; break; }
        }
        if (hit) {
            pushOne(manager, context, appWidgetId);
        } else {
            for (int id : ids) pushOne(manager, context, id);
        }
    }

    /** 单实例刷新：现读快照重建视图（含当前主题）+ 触发各格 ListView 重读快照（现算过期） */
    private static void pushOne(AppWidgetManager manager, Context context, int appWidgetId) {
        manager.updateAppWidget(appWidgetId, buildViews(context, appWidgetId, null));
        for (int lv : LV_IDS) {
            manager.notifyAppWidgetViewDataChanged(appWidgetId, lv);
        }
    }

    /** ＋ 按钮：打开桌面快捷新增弹窗（QuadQuickAddActivity 半透明浮层，不进 APP） */
    static PendingIntent openQuickAdd(Context context, int requestCode) {
        Intent i = new Intent(context, QuadQuickAddActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_HISTORY);
        return PendingIntent.getActivity(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** ⟳ 按钮：广播局部刷新（不进 APP）。按实例唯一 action + extra appWidgetId，requestCode 全应用唯一；
     *  显式组件 + FLAG_UPDATE_CURRENT 保证主题切换/重绘后点击绑定不被旧 PendingIntent 覆盖 */
    static PendingIntent refreshPending(Context context, int appWidgetId, int requestCode) {
        Intent i = new Intent(ACTION_REFRESH + "." + appWidgetId);
        i.setComponent(new ComponentName(context, XjtQuad4WidgetProvider.class));
        i.putExtra("appWidgetId", appWidgetId);
        return PendingIntent.getBroadcast(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** 列表行广播 Template（PendingIntentTemplate）：具体 tid/open/toquad 由行 fill-in 合入。
     *  必须 FLAG_MUTABLE：immutable 模板会忽略行 fill-in extras（tid/open 全空 → 点击无反应）；
     *  <API31 无此标志位按默认可变处理，显式组件收窄了可改面，仅 extras 可合并 */
    static PendingIntent itemTemplate(Context context, int appWidgetId) {
        Intent i = new Intent(ACTION_TOGGLE);
        i.setComponent(new ComponentName(context, XjtQuad4WidgetProvider.class));
        return PendingIntent.getBroadcast(context, XjtWidgetUtil.reqBtn(appWidgetId, BTN_ROW_TPL), i,
                PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** 组装单实例视图 */
    static RemoteViews buildViews(Context context, int appWidgetId, Bundle opts) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quad4_layout);

        JSONObject data = XjtWidgetUtil.readData(context);
        boolean night = XjtWidgetUtil.isNight(context);
        XjtWidgetUtil.applyBg(views, R.id.wq4_root, night, XjtWidgetUtil.optOpacity(data, "quad"));

        // 标题栏：标题→四象限页；＋→桌面快捷新增弹窗；⟳→广播局部刷新（不进 APP）；⚙→组件设置（进 APP）
        views.setOnClickPendingIntent(R.id.wq4_title, XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=quad", XjtWidgetUtil.reqBtn(appWidgetId, BTN_TITLE)));
        views.setOnClickPendingIntent(R.id.wq4_add, openQuickAdd(context,
                XjtWidgetUtil.reqBtn(appWidgetId, BTN_ADD)));
        views.setOnClickPendingIntent(R.id.wq4_refresh, refreshPending(context, appWidgetId,
                XjtWidgetUtil.reqBtn(appWidgetId, BTN_REFRESH)));
        views.setOnClickPendingIntent(R.id.wq4_cfg, XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=quadcfg", XjtWidgetUtil.reqBtn(appWidgetId, BTN_CFG)));
        views.setTextColor(R.id.wq4_title, XjtWidgetUtil.colorTitle(night));
        views.setTextColor(R.id.wq4_add, XjtWidgetUtil.colorAccent(night));
        views.setTextColor(R.id.wq4_refresh, XjtWidgetUtil.colorAccent(night));
        views.setTextColor(R.id.wq4_cfg, XjtWidgetUtil.colorAccent(night));

        JSONArray quad = data == null ? null : data.optJSONArray("quad");
        JSONObject w4 = data == null ? null : data.optJSONObject("wQuad4");
        JSONObject n4 = data == null ? null : data.optJSONObject("wQuad4N");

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

            // 过滤后总数（wQuad4N 优先）+ 空态文案（setEmptyView 按 Factory 数量显隐）
            int total = n4 == null ? n : n4.optInt("q" + c, n);
            String emptyText = on == 0 ? "已停用"
                    : (data == null ? XjtWidgetUtil.PLACEHOLDER : "暂无事项");

            renderCell(context, views, c, night, QUAD_NUMS[c] + " " + name,
                    on == 0 ? XjtWidgetUtil.colorTitle(night) : headColor,
                    total, emptyText, appWidgetId);
        }
        return views;
    }

    /** 单格渲染：格头（点击→四象限页）+ ListView 绑定（adapter/template/空态） */
    private static void renderCell(Context context, RemoteViews views, int c, boolean night,
                                   String headText, int headColor, int total, String emptyText,
                                   int appWidgetId) {
        views.setTextViewText(HEAD_IDS[c], headText);
        views.setTextColor(HEAD_IDS[c], headColor);
        views.setTextViewText(COUNT_IDS[c], String.valueOf(total));
        views.setTextColor(COUNT_IDS[c], XjtWidgetUtil.colorSecondary(night));
        views.setOnClickPendingIntent(HEAD_IDS[c], XjtWidgetUtil.openMain(context,
                XjtWidgetUtil.MOD_MEMO, "wt=quad", XjtWidgetUtil.reqRow(appWidgetId, c * 7 + 6)));

        // 每格独立 adapter（Factory 自读快照），空态 setEmptyView 自动显隐。
        // Intent 必须带唯一 action：filterEquals 不比较 extras，四个仅 extra 不同的 Intent
        // 会被系统判定相同并复用首个绑定的 IBinder（即 pos=0 的 Factory），
        // 导致四格列表全部渲染象限Ⅰ的条目
        Intent svc = new Intent(context, XjtQuad4WidgetService.class);
        svc.setAction(XjtQuad4WidgetService.POS_ACTION_PREFIX + c);
        svc.putExtra(XjtQuad4WidgetService.EXTRA_POS, c);
        views.setRemoteAdapter(LV_IDS[c], svc);
        views.setEmptyView(LV_IDS[c], EMPTY_IDS[c]);
        views.setPendingIntentTemplate(LV_IDS[c], itemTemplate(context, appWidgetId));
        views.setTextViewText(EMPTY_IDS[c], emptyText);
        views.setTextColor(EMPTY_IDS[c], XjtWidgetUtil.colorSecondary(night));
    }

    /** #RRGGBB 解析（非法回退默认色；Service 复用） */
    static int parseHex(String hex, int fallback) {
        try {
            if (hex == null || !hex.matches("#[0-9a-fA-F]{6}")) return fallback;
            return Color.parseColor(hex);
        } catch (Exception e) {
            return fallback;
        }
    }
}
