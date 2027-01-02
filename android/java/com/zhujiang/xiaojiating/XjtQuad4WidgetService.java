package com.zhujiang.xiaojiating;

import android.content.Context;
import android.content.Intent;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.StrikethroughSpan;
import android.view.View;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 四象限 2×2 组件的列表数据源（RemoteViewsService，仅系统以 BIND_REMOTEVIEWS 权限代宿主绑定）：
 * 每格一个 Factory（extra pos=2×2 位置序 0..3），读 widget_data.json 快照输出该象限
 * 过滤排序后的全部条目——超出格高的部分由 ListView 在象限内上下滑动展示（2.1.7 起，
 * 不再截断条数）。行内点击走 Provider 的 PendingIntentTemplate + 行 fill-in extras：
 *   复选框 → tid（广播 ACTION_TOGGLE 桌面直完成）；
 *   标题/时间/整行 → tid + open=1 + toquad（进 APP：详情或四象限页，按 cfg.quad.click）。
 * 颜色：复选框取象限头色（quad[i].color 自定义覆盖默认 4 色），深浅色自适应。
 */
public class XjtQuad4WidgetService extends RemoteViewsService {

    /** 象限 2×2 位置序（0..3），与 wQuad4.{q0..q3} 的 key 对应 */
    static final String EXTRA_POS = "pos";

    /** 每格绑定 Intent 的唯一 action 前缀（filterEquals 不比较 extras，见 Provider.renderCell 注释） */
    static final String POS_ACTION_PREFIX = "com.zhujiang.xiaojiating.action.WQ4_POS_";

    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new QuadFactory(this, intent.getIntExtra(EXTRA_POS, 0));
    }

    /** 单象限列表 Factory：onDataSetChanged 重读快照（pushUpdate 里 notifyAppWidgetViewDataChanged 触发） */
    static class QuadFactory implements RemoteViewsService.RemoteViewsFactory {
        private final Context ctx;
        private final int pos;
        private JSONArray rows = new JSONArray();
        private boolean on = true;       // 象限启用态（停用时 count=0，空态由 Provider 文案兜底）
        private boolean showTime = true; // cfg.quad.showTime：时间行显隐
        private boolean clickQuad = false; // cfg.quad.click：行标题点击 detail=false / quad=true
        private boolean night = false;
        private int headColor = 0xFFC05A4A;

        QuadFactory(Context ctx, int pos) {
            this.ctx = ctx.getApplicationContext();
            this.pos = Math.min(3, Math.max(0, pos));
        }

        @Override
        public void onCreate() {
            onDataSetChanged();
        }

        @Override
        public void onDestroy() {
        }

        @Override
        public int getCount() {
            return on ? rows.length() : 0;
        }

        @Override
        public void onDataSetChanged() {
            rows = new JSONArray();
            on = true;
            showTime = true;
            clickQuad = false;
            night = XjtWidgetUtil.isNight(ctx);
            headColor = (night ? XjtQuad4WidgetProvider.HEAD_DARK : XjtQuad4WidgetProvider.HEAD_LIGHT)[pos];
            JSONObject data = XjtWidgetUtil.readData(ctx);
            if (data == null) return; // 无快照：count=0，Provider 已置「打开小家庭同步数据」空态
            JSONObject cfgRoot = data.optJSONObject("cfg");
            JSONObject cfgO = cfgRoot == null ? null : cfgRoot.optJSONObject("quad");
            if (cfgO != null) {
                showTime = cfgO.optBoolean("showTime", true);
                clickQuad = "quad".equals(cfgO.optString("click", "detail"));
            }
            JSONArray quad = data.optJSONArray("quad");
            JSONObject qo = quad == null ? null : (pos < quad.length() ? quad.optJSONObject(pos) : null);
            if (qo != null) {
                on = qo.optInt("on", 1) != 0;
                headColor = XjtQuad4WidgetProvider.parseHex(qo.optString("color", ""), headColor);
            }
            JSONObject w4 = data.optJSONObject("wQuad4");
            JSONArray r = w4 == null ? null : w4.optJSONArray("q" + pos);
            if (r != null) rows = r;
        }

        @Override
        public RemoteViews getViewAt(int position) {
            RemoteViews rv = new RemoteViews(ctx.getPackageName(), R.layout.widget_quad4_row);
            JSONObject e = rows.optJSONObject(position);
            if (e == null) return rv;
            boolean done = e.optBoolean("done", false);
            String tid = e.optString("id", "");
            // 复选框 + 标题（已完成删除线置灰，Spannable 跨进程保留）
            rv.setTextViewText(R.id.wq4_rcb, done ? "✓" : "○");
            rv.setTextColor(R.id.wq4_rcb, done ? XjtWidgetUtil.colorSecondary(night) : headColor);
            CharSequence title = e.optString("text", "");
            if (done) {
                SpannableString ss = new SpannableString(title);
                ss.setSpan(new StrikethroughSpan(), 0, ss.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                title = ss;
            }
            rv.setTextViewText(R.id.wq4_rt, title);
            rv.setTextColor(R.id.wq4_rt, done ? XjtWidgetUtil.colorSecondary(night) : XjtWidgetUtil.colorBody(night));
            // 时间行（「每天 今天 09:49-10:00」，JS 生成；cfg 关闭或无时间为 gone）。
            // 过期标红（2027-01-02 v2.6.4 快照 ov 字段；2027-01-03 v2.6.6 改 Java 现算）：
            // 快照行带原始 due/tmode/st（widget-data.js v2.6.6 起）→ 每次重绘现算红字，
            // 时间推移后旧快照也能红对（⟳ 刷新/系统 update 重绘时 APP 不在场也可）；
            // 无原始字段回退快照 ov 布尔（旧版兼容）。红：亮 #C0392B / 暗 #FF8D7D，与页面 --due-overdue 一致
            String time = e.optString("time", "");
            boolean ov = !done && XjtWidgetUtil.ovOf(e);
            if (showTime && !time.isEmpty()) {
                rv.setTextViewText(R.id.wq4_rm, time);
                rv.setTextColor(R.id.wq4_rm, ov ? (night ? 0xFFFF8D7D : 0xFFC0392B)
                        : XjtWidgetUtil.colorSecondary(night));
                rv.setViewVisibility(R.id.wq4_rm, View.VISIBLE);
            } else {
                rv.setViewVisibility(R.id.wq4_rm, View.GONE);
            }
            // 行内点击分发（fill-in extras 合入 Provider 的广播 Template）
            rv.setOnClickFillInIntent(R.id.wq4_rcb, new Intent().putExtra("tid", tid));
            Intent open = new Intent()
                    .putExtra("tid", tid)
                    .putExtra("open", true)
                    .putExtra("toquad", clickQuad);
            rv.setOnClickFillInIntent(R.id.wq4_rt, open);
            rv.setOnClickFillInIntent(R.id.wq4_rm, open);
            rv.setOnClickFillInIntent(R.id.wq4_row, open);
            return rv;
        }

        @Override
        public RemoteViews getLoadingView() {
            return null; // 用默认加载态
        }

        @Override
        public int getViewTypeCount() {
            return 1;
        }

        @Override
        public long getItemId(int position) {
            return position;
        }

        @Override
        public boolean hasStableIds() {
            return false;
        }
    }
}
