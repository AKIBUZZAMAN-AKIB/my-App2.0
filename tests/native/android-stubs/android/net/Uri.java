package android.net;
public class Uri { private final java.net.URI u; private Uri(java.net.URI u){this.u=u;} public static Uri parse(String s){ try { return new Uri(new java.net.URI(s)); } catch(Exception e){ return new Uri(java.net.URI.create("x:/")); } } public String getHost(){ return u.getHost(); } }
