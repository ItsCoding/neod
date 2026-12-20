#!/usr/bin/perl
# Minimal RFB 3.8 client: connects to a unix socket, negotiates, prints the offered security types and (for "None") the ServerInit.
# Usage: rfb.pl /path/to/socket
use strict;
use warnings;
use IO::Socket::UNIX;

my $path = shift or die "usage: rfb.pl socket\n";
my $s = IO::Socket::UNIX->new(Peer => $path, Type => SOCK_STREAM) or die "connect $path: $!\n";
alarm 15;    # the whole conversation: sysread does not honour the socket timeout, a stalled server would hang the probe
$SIG{ALRM} = sub { die "timeout talking to $path\n" };

sub rd {
	my ($n) = @_;
	my $buf = '';
	while (length($buf) < $n) {
		my $got = sysread($s, my $chunk, $n - length($buf));
		die "short read (wanted $n, have " . length($buf) . ")\n" unless $got;
		$buf .= $chunk;
	}
	return $buf;
}

my $banner = rd(12);
chomp(my $b = $banner);
print "server banner: $b\n";
syswrite($s, "RFB 003.008\n");

my $count = unpack('C', rd(1));
die "server refused: " . rd(unpack('N', rd(4))) . "\n" if $count == 0;
my @types = unpack('C*', rd($count));
print "security types offered: @types (1=None 2=VNC auth)\n";
if (!grep { $_ == 1 } @types) {
	print "no 'None' security type, stopping after the handshake\n";
	exit 0;
}
syswrite($s, pack('C', 1));
my $result = unpack('N', rd(4));
print "security result: $result (0=ok)\n";
exit 1 if $result != 0;
syswrite($s, pack('C', 1));
my ($w, $h) = unpack('nn', rd(4));
rd(16);
my $name = rd(unpack('N', rd(4)));
print "ServerInit: ${w}x${h} name=\"$name\"\n";
