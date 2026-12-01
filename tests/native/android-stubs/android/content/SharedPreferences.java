package android.content;
import java.util.Map;
public interface SharedPreferences { String getString(String k,String d); boolean getBoolean(String k,boolean d); boolean contains(String k); Map<String,?> getAll(); Editor edit();
 interface Editor { Editor putString(String k,String v); Editor putBoolean(String k,boolean v); Editor remove(String k); Editor clear(); boolean commit(); void apply(); } }
