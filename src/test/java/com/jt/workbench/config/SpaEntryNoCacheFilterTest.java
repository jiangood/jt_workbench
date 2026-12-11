package com.jt.workbench.config;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class SpaEntryNoCacheFilterTest {

    private final SpaEntryNoCacheFilter filter = new SpaEntryNoCacheFilter();

    @Test
    void disablesCacheForEntryHtml() throws Exception {
        assertNoCache("/");
        assertNoCache("/index.html");
    }

    @Test
    void keepsAssetCacheHeadersUntouched() throws Exception {
        MockHttpServletRequest request = new MockHttpServletRequest("GET", "/assets/stock-abc.js");
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, new MockFilterChain());
        assertNull(response.getHeader("Cache-Control"));
    }

    private void assertNoCache(String path) throws Exception {
        MockHttpServletRequest request = new MockHttpServletRequest("GET", path);
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, new MockFilterChain());
        assertEquals("no-cache, no-store, must-revalidate", response.getHeader("Cache-Control"));
        assertEquals("no-cache", response.getHeader("Pragma"));
        assertEquals(0L, response.getDateHeader("Expires"));
    }
}
