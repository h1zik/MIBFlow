// Requests that never render a page must not consume pending flash messages —
// otherwise a background AJAX/SSE call can swallow the message meant for the next
// page the user actually sees.
const rendersHtml = (req) => {
    if (req.method !== 'GET') return false;
    if (req.xhr) return false;
    if (req.originalUrl.startsWith('/api/')) return false;
    if (req.originalUrl.startsWith('/notifications')) return false;
    const accept = req.headers.accept || '';
    return accept.includes('text/html') || accept === '' || accept === '*/*';
};

module.exports = (req, res, next) => {
    res.locals.path = req.path;
    res.locals.userRole = req.user?.role || null;
    res.locals.userId = req.user?.id || null;

    // Expose flash messages to every view as `success` / `error`, which is what
    // views/partials/flash.ejs reads. Previously each controller had to pass these
    // explicitly, so `req.flash('error', …)` followed by a redirect silently showed
    // nothing on any page that didn't happen to set them.
    // A view that passes its own `error` (e.g. a re-rendered form) still wins, because
    // render-time locals override res.locals.
    res.locals.success = null;
    res.locals.error = null;
    if (typeof req.flash === 'function' && rendersHtml(req)) {
        const success = req.flash('success');
        const error = req.flash('error');
        if (success.length) res.locals.success = success.join(' ');
        if (error.length) res.locals.error = error.join(' ');
    }

    next();
};
