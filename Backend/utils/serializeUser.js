function serializeUser(user) {
    if (!user) return null;

    return {
        id: user._id || user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role || 'student',
        creatorStatus: user.creatorStatus || 'not_applied',
        phone: user.phone || '',
        country: user.country || '',
        avatar: (user.avatar && user.avatar !== 'undefined' && user.avatar !== 'null') ? user.avatar : ((user.profilePicture && user.profilePicture !== 'undefined' && user.profilePicture !== 'null') ? user.profilePicture : ''),
        profilePicture: (user.profilePicture && user.profilePicture !== 'undefined' && user.profilePicture !== 'null') ? user.profilePicture : ((user.avatar && user.avatar !== 'undefined' && user.avatar !== 'null') ? user.avatar : ''),
        creatorHeadline: user.creatorHeadline || '',
        creatorBio: user.creatorBio || '',
        expertise: Array.isArray(user.expertise) ? user.expertise : [],
        languagesSpoken: Array.isArray(user.languagesSpoken) ? user.languagesSpoken : [],
        socialLinks: user.socialLinks || {},
        isVerified: Boolean(user.isVerified),
        subscriptionStatus: user.subscriptionStatus || 'none',
        walletBalance: Number(user.walletBalance || 0),
        referralEarnings: Number(user.referralEarnings || 0),
    };
}

module.exports = { serializeUser };
