package com.vormirtech.lafragranza;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {

    private static final int PICK_FILE = 42;
    private static final String WA = "com.whatsapp";
    private static final String WA_BIZ = "com.whatsapp.w4b";

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        web.setBackgroundColor(0xFFF6F4F2);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setTextZoom(100);

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith("file:")) return false;
                if (url.startsWith("https://wa.me/") || url.startsWith("https://api.whatsapp.com/")) {
                    openWhatsApp(url, "auto");
                } else {
                    openExternal(url);
                }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), PICK_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        if (state != null) {
            web.restoreState(state);
        } else {
            web.loadUrl("file:///android_asset/index.html");
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null) web.saveState(out);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == PICK_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            fileCallback = null;
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("(window.__back ? window.__back() : false)", value -> {
            if (!"true".equals(value)) finish();
        });
    }

    /* ---------------- helpers ---------------- */

    private boolean installed(String pkg) {
        return getPackageManager().getLaunchIntentForPackage(pkg) != null;
    }

    /** WhatsApp apps to try, in order. pref: auto | business | normal */
    private String[] waOrder(String pref) {
        boolean biz = installed(WA_BIZ), normal = installed(WA);
        if ("normal".equals(pref)) return new String[]{WA, WA_BIZ};
        if ("business".equals(pref)) return new String[]{WA_BIZ, WA};
        if (biz && !normal) return new String[]{WA_BIZ};
        if (normal && !biz) return new String[]{WA};
        return new String[]{WA_BIZ, WA};
    }

    private void openExternal(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (ActivityNotFoundException e) {
            toast("No app found to open this link");
        }
    }

    private void openWhatsApp(String url, String pref) {
        for (String pkg : waOrder(pref)) {
            if (!installed(pkg)) continue;
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                i.setPackage(pkg);
                startActivity(i);
                return;
            } catch (ActivityNotFoundException ignored) { }
        }
        openExternal(url);
    }

    private Uri writeShareFile(String base64, String name) throws Exception {
        File dir = new File(getCacheDir(), "share");
        if (!dir.exists()) dir.mkdirs();
        String safe = name.replaceAll("[^A-Za-z0-9._-]", "_");
        File f = new File(dir, safe);
        byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return FileProvider.getUriForFile(this, getPackageName() + ".files", f);
    }

    private Intent sendIntent(Uri uri, String mime, String text) {
        Intent i = new Intent(Intent.ACTION_SEND);
        i.setType(mime);
        i.putExtra(Intent.EXTRA_STREAM, uri);
        if (text != null && !text.isEmpty()) i.putExtra(Intent.EXTRA_TEXT, text);
        i.setClipData(ClipData.newRawUri("", uri));
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return i;
    }

    private static String[] doHttp(String method, String url, String key, String body) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(20000);
            c.setReadTimeout(180000);
            c.setRequestProperty("Content-Type", "application/json");
            if (key != null && !key.isEmpty()) c.setRequestProperty("x-goog-api-key", key);
            if ("POST".equals(method) && body != null) {
                c.setDoOutput(true);
                try (OutputStream o = c.getOutputStream()) {
                    o.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String txt = "";
            if (in != null) {
                ByteArrayOutputStream b = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
                in.close();
                txt = new String(b.toByteArray(), StandardCharsets.UTF_8);
            }
            return new String[]{String.valueOf(code), txt};
        } catch (Exception e) {
            return new String[]{"0", ""};
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void toast(String msg) {
        runOnUiThread(() -> Toast.makeText(this, msg, Toast.LENGTH_SHORT).show());
    }

    /* ---------------- JavaScript bridge ---------------- */

    public class Bridge {

        /** Share any file (bill image, backup, CSV) through the Android share sheet. */
        @JavascriptInterface
        public void shareFile(String base64, String name, String mime, String text) {
            runOnUiThread(() -> {
                try {
                    Uri uri = writeShareFile(base64, name);
                    startActivity(Intent.createChooser(sendIntent(uri, mime, text), "Share " + name));
                } catch (Exception e) {
                    toast("Could not share: " + e.getMessage());
                }
            });
        }

        /** Send a file straight into the customer's WhatsApp chat (falls back to the share sheet). */
        @JavascriptInterface
        public void shareWhatsApp(String base64, String name, String mime, String phone, String text, String pref) {
            runOnUiThread(() -> {
                Uri uri;
                try {
                    uri = writeShareFile(base64, name);
                } catch (Exception e) {
                    toast("Could not create bill image");
                    return;
                }
                for (String pkg : waOrder(pref)) {
                    if (!installed(pkg)) continue;
                    try {
                        Intent i = sendIntent(uri, mime, text);
                        i.setPackage(pkg);
                        if (phone != null && !phone.isEmpty()) i.putExtra("jid", phone + "@s.whatsapp.net");
                        startActivity(i);
                        return;
                    } catch (ActivityNotFoundException ignored) { }
                }
                startActivity(Intent.createChooser(sendIntent(uri, mime, text), "Send bill"));
            });
        }

        /** Open a wa.me link in WhatsApp / WhatsApp Business. */
        @JavascriptInterface
        public void openWhatsApp(String url, String pref) {
            runOnUiThread(() -> MainActivity.this.openWhatsApp(url, pref));
        }

        @JavascriptInterface
        public void copy(String text) {
            runOnUiThread(() -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("La Fragranza bill", text));
            });
        }

        /** HTTP request for the Gemini API, done natively (no CORS limits). Result goes to window.__httpCb. */
        @JavascriptInterface
        public void http(String id, String method, String url, String key, String body) {
            new Thread(() -> {
                String[] res = doHttp(method, url, key, body);
                String js = "window.__httpCb(" + JSONObject.quote(id) + "," + res[0] + "," + JSONObject.quote(res[1]) + ")";
                runOnUiThread(() -> web.evaluateJavascript(js, null));
            }).start();
        }

        @JavascriptInterface
        public boolean hasApp(String pkg) {
            return installed(pkg);
        }
    }
}
