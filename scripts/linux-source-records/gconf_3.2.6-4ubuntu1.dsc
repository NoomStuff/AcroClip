-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA1

Format: 3.0 (quilt)
Source: gconf
Binary: gconf2, gconf-service, gconf-service-backend, gconf2-common, gconf-defaults-service, libgconf-2-4, libgconf2-4, libgconf2-dev, libgconf2-doc, gir1.2-gconf-2.0
Architecture: any all
Version: 3.2.6-4ubuntu1
Maintainer: Ubuntu Desktop Team <ubuntu-desktop@lists.ubuntu.com>
Uploaders: Andreas Henriksson <andreas@fatal.se>, Debian GNOME Maintainers <pkg-gnome-maintainers@lists.alioth.debian.org>, Jeremy Bicha <jbicha@ubuntu.com>, Laurent Bigonville <bigon@debian.org>
Homepage: http://projects.gnome.org/gconf/
Standards-Version: 3.9.4
Vcs-Bzr: https://code.launchpad.net/~ubuntu-desktop/gconf/ubuntu
Testsuite: autopkgtest
Build-Depends: debhelper (>= 8.1.3), cdbs (>= 0.4.93), dh-autoreconf, gnome-pkg-tools (>= 0.14), gtk-doc-tools (>= 1.0), libglib2.0-dev (>= 2.31.0), libdbus-1-dev (>= 1.0.0), libdbus-glib-1-dev (>= 0.74), libxml2-dev, libgtk-3-dev, libpolkit-gobject-1-dev, libldap2-dev, intltool (>= 0.35.0), libxml-parser-perl, gettext, python3, libglib2.0-doc, gobject-introspection (>= 0.9.12-4~), libgirepository1.0-dev (>= 0.10.7-1~)
Package-List:
 gconf-defaults-service deb libs optional arch=any
 gconf-service deb libs optional arch=any
 gconf-service-backend deb libs optional arch=any
 gconf2 deb libs optional arch=any
 gconf2-common deb libs optional arch=all
 gir1.2-gconf-2.0 deb introspection optional arch=any
 libgconf-2-4 deb libs optional arch=any
 libgconf2-4 deb oldlibs optional arch=any
 libgconf2-dev deb libdevel optional arch=any
 libgconf2-doc deb doc optional arch=all
Checksums-Sha1:
 a90d3ac08dc454f927c8d3024f52d4d57e3ff613 1559904 gconf_3.2.6.orig.tar.xz
 d98588606a076fa818b0d52f8d892a885c19ac99 34816 gconf_3.2.6-4ubuntu1.debian.tar.xz
Checksums-Sha256:
 1912b91803ab09a5eed34d364bf09fe3a2a9c96751fde03a4e0cfa51a04d784c 1559904 gconf_3.2.6.orig.tar.xz
 5e00f57a5bf5ab0d3460bd41be2be0e8ae6e1785d4882f8268244e672327a19c 34816 gconf_3.2.6-4ubuntu1.debian.tar.xz
Files:
 2b16996d0e4b112856ee5c59130e822c 1559904 gconf_3.2.6.orig.tar.xz
 1f3a509989ef846ab1f413500874ac62 34816 gconf_3.2.6-4ubuntu1.debian.tar.xz
Debian-Vcs-Browser: https://anonscm.debian.org/viewvc/pkg-gnome/desktop/unstable/gconf/
Debian-Vcs-Svn: svn://anonscm.debian.org/pkg-gnome/desktop/unstable/gconf
Original-Maintainer: Josselin Mouette <joss@debian.org>

-----BEGIN PGP SIGNATURE-----
Version: GnuPG v1

iEYEARECAAYFAlk/9y4ACgkQQxo87aLX0pIYcACeN50kVeBZot8aiCjKKJmbTreH
MXoAoMBByrNfHn9jT9MwxS5b3cn88/oZ
=EIo/
-----END PGP SIGNATURE-----
