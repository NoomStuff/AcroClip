-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA512

Format: 3.0 (quilt)
Source: libnotify
Binary: libnotify-dev, libnotify4, libnotify-bin, libnotify-doc, gir1.2-notify-0.7
Architecture: any all
Version: 0.7.7-3ubuntu0.18.04.1
Maintainer: Ubuntu Developers <ubuntu-devel-discuss@lists.ubuntu.com>
Uploaders: Emilio Pozuelo Monfort <pochu@debian.org>, Jeremy Bicha <jbicha@debian.org>, Laurent Bigonville <bigon@debian.org>, Martin Pitt <mpitt@debian.org>, Michael Biebl <biebl@debian.org>
Standards-Version: 4.1.2
Vcs-Browser: https://salsa.debian.org/gnome-team/libnotify/tree/ubuntu/bionic
Vcs-Git: https://salsa.debian.org/gnome-team/libnotify.git -b ubuntu/bionic
Testsuite: autopkgtest
Testsuite-Triggers: build-essential, dbus, notification-daemon, pkg-config, xauth, xvfb
Build-Depends: debhelper (>= 11), libglib2.0-dev (>= 2.26), libgtk-3-dev (>= 3.0.0), libgdk-pixbuf2.0-dev, libpopt-dev, gnome-pkg-tools (>= 0.7), gobject-introspection (>= 0.9.12-5~), libgirepository1.0-dev (>= 0.9.12), gtk-doc-tools (>= 1.14)
Package-List:
 gir1.2-notify-0.7 deb introspection optional arch=any
 libnotify-bin deb utils optional arch=any
 libnotify-dev deb libdevel optional arch=any
 libnotify-doc deb doc optional arch=all
 libnotify4 deb libs optional arch=any
Checksums-Sha1:
 4cdf482737df504ac37f5489940b5c7ea5e18d57 285356 libnotify_0.7.7.orig.tar.xz
 77be9d541a2ed73a98bb77c679c77a19c4069d85 12696 libnotify_0.7.7-3ubuntu0.18.04.1.debian.tar.xz
Checksums-Sha256:
 9cb4ce315b2655860c524d46b56010874214ec27e854086c1a1d0260137efc04 285356 libnotify_0.7.7.orig.tar.xz
 2e2d0b3159e7ade0d24077c5d075e741d5da932fce3cd7ce7629d4e146d6b81a 12696 libnotify_0.7.7-3ubuntu0.18.04.1.debian.tar.xz
Files:
 e9d911f6a22435e0b922f2fe71212b59 285356 libnotify_0.7.7.orig.tar.xz
 9377c40617c93f5ee8dbfa07a75510d0 12696 libnotify_0.7.7-3ubuntu0.18.04.1.debian.tar.xz
Debian-Vcs-Browser: https://salsa.debian.org/gnome-team/libnotify
Debian-Vcs-Git: https://salsa.debian.org/gnome-team/libnotify.git
Original-Maintainer: Debian GNOME Maintainers <pkg-gnome-maintainers@lists.alioth.debian.org>

-----BEGIN PGP SIGNATURE-----
Version: GnuPG v1

iQIcBAEBCgAGBQJijlpyAAoJEOVkucJ1vdUuwqIQAKj+b59fuyNgK1O2xZQ07cjR
1qYw1yBDF5QCEI4dzWa9u8P8YpDbc2j1r5iA0o7vKovawUxg6CG1C22H1N5UEuLQ
udPEJnULQ8yCBsG1g69QBrUjwY4PJ5o7Va0sVKTj57BIVy+K9mNEfGd+Ww5SyC21
d3vOwRTz17fq+lEtRy4IJD44s4vkeiiz67NuSSk7xYl+MTns0EmCmW+t1ZT0tmzB
Ov60uZ17NbNffhnjb87UgD3u0Q33rlgvUrHk9N4D2cQWIo2/5SeEksJ/SBXcw7KW
zS59IkZizyPrIuH7Pq6xTpWYHsi3kjgasDSJVIQQe9ON6mLIv0as4NaY+zWw8aZG
z/q1rNTSz2JCAbfZhT02onPUIzbP1+O13CPVtZhUv7bWs6zy8eENhZeFW6o439PU
jmD+YnJ8dIkAtKHFvxU0e146DqBntIS+V/hEHXuu+sQifN6rqAQb5JhmsOts+u3I
APvkEQboAsh1EBmPIVzA/EuCnYyH7Jd0VQhLNTPtSXSmSZagkaxhtlKBwd26LqTI
uYClGEMWSsgqoYwnp+rJAC+4UqoZtVWkUcJzHPtMRJ75ZNyWW024HJ7hcRDJ+0YJ
BNLhYOo1ZrWXG42tChEe3AhVoCmYcwP+qVkiAVmmmCQBe4mq7+j5Io7AY05ui3RD
ymTemhZzT7cJr/p81bSf
=AZVN
-----END PGP SIGNATURE-----
