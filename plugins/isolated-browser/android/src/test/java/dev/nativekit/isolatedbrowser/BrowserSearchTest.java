package dev.nativekit.isolatedbrowser;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class BrowserSearchTest {
    @Test public void keywordsBecomeSearches() {
        assertEquals("https://www.google.com/search?q=rajshahi+weather", BrowserLogic.resolveInput("rajshahi weather", "google"));
        assertEquals("https://www.bing.com/search?q=hello", BrowserLogic.resolveInput("hello", "bing"));
        assertEquals("https://search.yahoo.com/search?p=hello", BrowserLogic.resolveInput("hello", "yahoo"));
        assertEquals("https://www.google.com/search?q=hello", BrowserLogic.resolveInput("hello", "unknown-engine"));
    }

    @Test public void addressesOpenDirectly() {
        assertEquals("https://example.com", BrowserLogic.resolveInput("example.com", "google"));
        assertEquals("https://example.com/a?b=1", BrowserLogic.resolveInput("http://example.com/a?b=1", "google"));
        assertEquals("https://ru.ac.bd", BrowserLogic.resolveInput("ru.ac.bd", "google"));
    }

    @Test public void everyEngineHasSearchAndSuggestTemplates() {
        for (String[] engine : BrowserLogic.SEARCH_ENGINES) {
            assertEquals(4, engine.length);
            assertTrue(engine[2].startsWith("https://") && engine[2].contains("%s"));
            assertTrue(engine[3].startsWith("https://") && engine[3].contains("%s"));
            assertTrue(BrowserLogic.isEngine(engine[0]));
            String results = BrowserLogic.searchUrl("test query", engine[0]);
            assertEquals(engine[0], "test query", BrowserLogic.searchQueryOf(results));
        }
        assertFalse(BrowserLogic.isEngine("nope"));
        assertNull(BrowserLogic.suggestUrl("  ", "google"));
    }

    @Test public void parsesOpenSearchSuggestions() {
        String body = "[\"rajshahi\",[\"rajshahi\",\"rajshahi university\",\"Rajshahi University\",\"\\u09b0\\u09be\\u099c\"],[],{\"x\":1}]";
        List<String> out = SearchSuggestions.parse(body, "Rajshahi");
        assertEquals(Arrays.asList("rajshahi university", "\u09b0\u09be\u099c"), out);
    }

    @Test public void parsesQwantSuggestions() {
        String body = "{\"status\":\"success\",\"data\":{\"items\":[{\"value\":\"a b\",\"suggestType\":0},{\"value\":\"c\"}]}}";
        assertEquals(Arrays.asList("a b", "c"), SearchSuggestions.parse(body, "a"));
    }

    @Test public void badBodiesGiveNoSuggestions() {
        assertTrue(SearchSuggestions.parse("", "a").isEmpty());
        assertTrue(SearchSuggestions.parse("<html>", "a").isEmpty());
        assertTrue(SearchSuggestions.parse(null, "a").isEmpty());
    }
}
