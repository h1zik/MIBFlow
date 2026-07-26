module.exports = (req, res, next) => {
    res.locals.path = req.path;
    res.locals.userRole = req.user?.role || null;
    res.locals.userId = req.user?.id || null;

    // NOTE: flash messages are deliberately NOT read here.
    //
    // express-flash proxies res.render and sets res.locals.messages = req.flash() at render
    // time, which is exactly right: the flash is consumed only when a page is actually
    // rendered, so a background AJAX call or an asset request can't swallow the message meant
    // for the next page the user sees. Reading req.flash() in this middleware would consume it
    // on every request. views/partials/flash.ejs renders `messages`.
    next();
};
