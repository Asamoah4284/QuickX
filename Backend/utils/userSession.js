/**
 * Rules every member sign-in must pass, shared by the auth middlewares.
 *
 * - The account must have proved its phone or email with a code (`isVerified`).
 * - A token issued before the last password change is no longer valid.
 *
 * Returns null when the user may continue, or { status, body } to send back.
 */
function sessionProblem(user, decoded) {
    if (!user) return { status: 401, body: { message: 'Please sign in again' } };
    if (user.passwordChangedAt && decoded?.iat) {
        // iat is whole seconds; allow the token issued in the same second as the reset.
        if (decoded.iat * 1000 < new Date(user.passwordChangedAt).getTime() - 1000) {
            return { status: 401, body: { code: 'SESSION_ENDED', message: 'Your password was changed. Please sign in again.' } };
        }
    }
    if (!user.isVerified) {
        return {
            status: 403,
            body: {
                code: 'NOT_VERIFIED',
                message: 'Confirm your account with the code we send you, then sign in again.',
                email: user.email || '',
            },
        };
    }
    return null;
}

module.exports = { sessionProblem };
