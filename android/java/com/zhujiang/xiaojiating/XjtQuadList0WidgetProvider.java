package com.zhujiang.xiaojiating;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.widget.RemoteViews;

/** 象限待办列表小组件：q0 重要且紧急 */
public class XjtQuadList0WidgetProvider extends XjtQuadListBase {

    @Override
    protected int quadIndex() {
        return 0;
    }

    @Override
    protected Class<?> providerClass() {
        return XjtQuadList0WidgetProvider.class;
    }

    /** JS 桥写完数据后由 MainActivity 一并调用，刷新全部实例 */
    public static void pushUpdate(Context context) {
        AppWidgetManager.getInstance(context).updateAppWidget(
                new ComponentName(context, XjtQuadList0WidgetProvider.class),
                XjtQuadListBase.buildViews(context, 0));
    }
}
