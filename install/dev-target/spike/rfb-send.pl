#!/usr/bin/perl
# RFB 3.8 client that sends input to a VNC unix socket (the A4 spike, see 09-vm-input.sh). Shared session, security type None.
# Usage: rfb-send.pl SOCKET ACTION...
#   k:HEXKEYSYM:1|0      one KeyEvent (down or up)
#   p:X:Y:MASK           one PointerEvent
#   t:LAYOUT:TEXT        types TEXT as the packages/host keymap tables do (LAYOUT us or de): shift and AltGr are held explicitly
#   w:MS                 wait
#   hold:SECONDS         stay connected (the owner's viewer stand-in) and print nothing more
# Every KeyEvent and PointerEvent is followed by a pause of $RFB_DELAY_MS milliseconds (default 5). Prints ServerInit and a count.
use strict;
use warnings;
use IO::Socket::UNIX;
use Time::HiRes qw(usleep);

my $path = shift or die "usage: rfb-send.pl socket action...\n";
my $s = IO::Socket::UNIX->new(Peer => $path, Type => SOCK_STREAM) or die "connect $path: $!\n";
alarm 600;
$SIG{ALRM} = sub { die "timeout\n" };

sub rd {
	my ($n) = @_;
	my $buf = '';
	while (length($buf) < $n) {
		my $got = sysread($s, my $chunk, $n - length($buf));
		die "short read\n" unless $got;
		$buf .= $chunk;
	}
	return $buf;
}

rd(12);
syswrite($s, "RFB 003.008\n");
my $count = unpack('C', rd(1));
die "refused\n" if $count == 0;
my @types = unpack('C*', rd($count));
die "no None security type (@types)\n" unless grep { $_ == 1 } @types;
syswrite($s, pack('C', 1));
die "security failed\n" if unpack('N', rd(4)) != 0;
syswrite($s, pack('C', 1));    # ClientInit: shared
my ($w, $h) = unpack('nn', rd(4));
rd(16);
my $name = rd(unpack('N', rd(4)));
print "ServerInit: ${w}x${h} name=\"$name\"\n";

my $delay_us = (defined $ENV{RFB_DELAY_MS} ? $ENV{RFB_DELAY_MS} : 5) * 1000;
sub key {
	my ($sym, $down) = @_;
	syswrite($s, pack('CCnN', 4, $down, 0, $sym));
	usleep($delay_us) if $delay_us > 0;
}
sub ptr {
	my ($x, $y, $mask) = @_;
	syswrite($s, pack('CCnn', 5, $mask, $x, $y));
	usleep($delay_us) if $delay_us > 0;
}

my $SHIFT = 0xffe1;
my $ALTGR = 0xfe03;
my %DE_SHIFT = map { $_ => 1 } split //, q{!"$%&/()=?*'_:;>};
my %DE_ALTGR = map { $_ => 1 } split //, '@[]{}\\~|';
my %US_SHIFT = map { $_ => 1 } split //, q{~!@#$%^&*()_+{}|:"<>?};

sub type_text {
	my ($layout, $text) = @_;
	for my $c (split //, $text) {
		my $sym = ord($c);
		my @mods;
		if ($c eq "\n") { $sym = 0xff0d }
		elsif ($c eq "\t") { $sym = 0xff09 }
		elsif ($layout eq 'de') {
			push @mods, $SHIFT if $c =~ /[A-Z]/ || $DE_SHIFT{$c};
			push @mods, $ALTGR if $DE_ALTGR{$c};
		} else {
			push @mods, $SHIFT if $c =~ /[A-Z]/ || $US_SHIFT{$c};
		}
		key($_, 1) for @mods;
		key($sym, 1);
		key($sym, 0);
		key($_, 0) for reverse @mods;
	}
}

for my $action (@ARGV) {
	if ($action =~ /^k:([0-9a-fA-F]+):([01])$/) { key(hex($1), $2) }
	elsif ($action =~ /^p:(\d+):(\d+):(\d+)$/) { ptr($1, $2, $3) }
	elsif ($action =~ /^t:(us|de):(.*)$/s) { type_text($1, $2) }
	elsif ($action =~ /^w:(\d+)$/) { usleep($1 * 1000) }
	elsif ($action =~ /^hold:(\d+)$/) { sleep $1 }
	else { die "bad action $action\n" }
}
usleep(100000);
print "sent " . scalar(@ARGV) . " actions\n";
