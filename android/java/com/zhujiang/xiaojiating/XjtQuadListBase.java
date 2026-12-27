package com.zhujiang.xiaojiating;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 象限待办列表小组件基类（4×3，奶油米色风）：标题=象限名+计数，4 行该象限未完成待办
 * （行前空心圆环，带 role 时行尾加〔role〕），行/标题深链打开备忘待办四象限页。
 * 0..3 四个子类共用同一布局与深链目标，仅取数下标不同。
 */
public abstract class XjtQuadListBase extends AppWidgetProvider {

    /** 整卡深链 requestCode（4 个象限列表目标一致，可共用同一个 PendingIntent） */
    protected static final int REQ_QUAD_LIST = 200;

    /** 列表行数（与布局 wql_r0..r3 对应） */
    private static final int MAX_ROWS = 4;

    /** quad 数组缺失时的象限名兜底 */
    private static final String[] QUAD_NAMES = {"重要且紧急", "重要不紧急", "紧急不重要", "不紧急不重要"};

    /** 该实例对应象限下标 0..3 */
    protected abstract int quadIndex();

    /** 用于 ComponentName 定位自身 receiver */
    protected abstract Class<?> providerClass();

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        RemoteViews views = buildViews(context, quadIndex());
        for (int id : appWidgetIds) {
            manager.updateAppWidget(id, views);
        }
    }

    @Override
    public void onEnabled(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        manager.updateAppWidget(new ComponentName(context, providerClass()), buildViews(context, quadIndex()));
    }

    /** 组装视图：标题 quad[n].name/n，行取 quadItems.qN[].text（role 加行尾〔role〕） */
    static RemoteViews buildViews(Context context, int qi) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quad_list_layout);

        // 行/标题目标一致：整卡绑同一个 PendingIntent 即可
        views.setOnClickPendingIntent(R.id.wql_root,
                XjtWidgetUtil.openMain(context, XjtWidgetUtil.MOD_MEMO, "tab=quad", REQ_QUAD_LIST));

        JSONObject data = XjtWidgetUtil.readData(context);
        if (data == null) {
            views.setTextViewText(R.id.wql_title, QUAD_NAMES[qi]);
            showEmpty(views, XjtWidgetUtil.PLACEHOLDER);
            XjtWidgetUtil.setFooter(views, R.id.wql_time, null);
            return views;
        }

        // 标题：象限名 + 计数（quad 数组缺失时用兜底名与 0）
        String name = QUAD_NAMES[qi];
        int total = 0;
        JSONArray quad = data.optJSONArray("quad");
        if (quad != null && qi < quad.length()) {
            JSONObject o = quad.optJSONObject(qi);
            if (o != null) {
                name = o.optString("name", name);
                total = o.optInt("n", 0);
            }
        }
        views.setTextViewText(R.id.wql_title, name + " · " + total);

        // 行：quadItems.qN[]，text 为空的条目跳过
        JSONObject quadItems = data.optJSONObject("quadItems");
        JSONArray items = quadItems == null ? null : quadItems.optJSONArray("q" + qi);
        String[] texts = new String[MAX_ROWS];
        int ri = 0;
        if (items != null) {
            for (int i = 0; i < items.length() && ri < MAX_ROWS; i++) {
                JSONObject e = items.optJSONObject(i);
                if (e == null) continue;
                String t = e.optString("text", "");
                if (t.isEmpty()) continue;
                String role = e.optString("role", "");
                texts[ri++] = role.isEmpty() ? t : t + "〔" + role + "〕";
            }
        }

        if (ri == 0) {
            showEmpty(views, "该象限暂无待办");
        } else {
            views.setViewVisibility(R.id.wql_empty, View.GONE);
            boolean[] shown = new boolean[MAX_ROWS];
            for (int i = 0; i < MAX_ROWS; i++) {
                if (i < ri) {
                    views.setTextViewText(rowId(i), texts[i]);
                    views.setViewVisibility(rowId(i), View.VISIBLE);
                    shown[i] = true;
                } else {
                    views.setViewVisibility(rowId(i), View.GONE);
                }
            }
            XjtWidgetUtil.setSeparators(views, sepIds(), shown);
        }
        XjtWidgetUtil.setFooter(views, R.id.wql_time, data);
        return views;
    }

    /** 空态：显示空态文案并隐藏全部行与分隔线 */
    private static void showEmpty(RemoteViews views, String text) {
        XjtWidgetUtil.showListEmpty(views, R.id.wql_empty, text, rowIds(), sepIds());
    }

    private static int[] rowIds() {
        return new int[]{R.id.wql_r0, R.id.wql_r1, R.id.wql_r2, R.id.wql_r3};
    }

    private static int[] sepIds() {
        return new int[]{R.id.wql_s0, R.id.wql_s1, R.id.wql_s2};
    }

    private static int rowId(int i) {
        return rowIds()[i];
    }
}
