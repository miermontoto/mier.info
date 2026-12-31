# encoding: utf-8
# frozen_string_literal: true

class Commit
	attr_accessor :message, :date, :version, :title, :hash, :author, :body, :url

	def to_json(*a)
		{
			"title" => title,
			"message" => message,
			"date" => date,
			"hash" => hash,
			"version" => version,
			"url" => url
		}.to_json(*a)
	end
end


class Version
	# versions are in the form XX.y (major.minor)
	# they can also have a channel (alpha, beta, rc) and a channel number (optional)
	# examples: 18.1, 18.0 RC1, 19.0 alpha 2, 20.1 beta2
	# if no channel is mentioned, it's assumed to be RTW
	attr_accessor :major, :minor, :channel, :channel_number

	def to_json(*a)
		{
			"major" => major,
			"minor" => minor,
			"channel" => channel,
			"channel_number" => channel_number
		}.to_json(*a)
	end
end

def log(msg)
	puts "changelog!: #{msg}"
end

require 'json'
require 'time'
require 'open-uri'

$DELIM = "¿¿¡¡"
$ALLOWED_AUTHORS = ["miermontoto", "Juan Mier"]
$DEPLOYMENTS_PATH = "src/content/data/deployments.json"
$CHECKS_API = "https://api.github.com/repos/miermontoto/mier.info/commits/%s/check-runs"
$DEPLOYMENT_URL = %r{https://\h{8}\.mier-info\.pages\.dev}
$CHECKS_TIMEOUT = 3

# obtiene la url del último despliegue correcto a partir de los checks del commit
def fetch_deployment(hash)
	response = URI(format($CHECKS_API, hash)).open(open_timeout: $CHECKS_TIMEOUT, read_timeout: $CHECKS_TIMEOUT).read
	JSON.parse(response)["check_runs"]
		.select { |check| check["conclusion"] == "success" }
		.filter_map { |check| check.dig("output", "summary")&.slice($DEPLOYMENT_URL) }.first
rescue StandardError => e
	log("couldn't fetch deployment for #{hash[0, 7]}: #{e.message}")
	nil
end

start = Time.now

# intenta hacer unshallow del repositorio
if `git rev-parse --is-shallow-repository`.strip == "true"
	log("repository is shallow, fetching full history")
	unshallow_result = system("git fetch --unshallow 2>&1")
	if unshallow_result == false
		log("unshallow failed, trying regular fetch")
		system("git fetch --all --prune 2>&1")
	end
else
	log("repository is not shallow")
end


branch = `git rev-parse --abbrev-ref HEAD`.strip
raw = `git log #{branch} --pretty=format:"%B||%ad||%H||%an#{$DELIM}" --date=short`.force_encoding('UTF-8')
log("found #{raw.split($DELIM).length} commits")

commits = []
raw.split($DELIM).each do |line|
	commit = Commit.new
	commit.body, commit.date, commit.hash, commit.author = line.split("||")
	commit.author.strip!
	commit.hash.strip!

	# filter out commits
	next unless $ALLOWED_AUTHORS.include?(commit.author)   # discard commits from other authors
	next if commit.body =~ /Merge pull request/    # discard merge commits
	next if commit.body !~ /^\d{1,2}\.\d{1,2}(.*)/ # discard commits that don't have a version number (XX.y)

	# process version
	commit.version = Version.new
	commit.version.major, commit.version.minor = commit.body.match(/^(\d{1,2})\.(\d{1,2})(.*)/).captures
	channel_matches = commit.body.match(/(alpha|beta|RC)( ?\d?)/)
	if channel_matches then
		channel_matches = channel_matches.captures.compact
		commit.version.channel = channel_matches.first
		commit.version.channel_number = channel_matches.last if channel_matches.length > 1
	end

	# process commit message
	split = commit.body.split("\n")
	split.shift unless commits.length == 0
	split.shift if split.first == ""
	if split.length > 1 then
		commit.title = split.first
		commit.message = split.drop(1).join("\n")
	else
		commit.title = commit.body
	end
	commit.title.strip!

	# sanitize HTML content
	commit.title = commit.title.gsub(/</, "&lt;").gsub(/>/, "&gt;")
	commit.message = commit.message.gsub(/</, "&lt;").gsub(/>/, "&gt;") unless commit.message.nil?

	# process markdown code as HTML
	commit.title = commit.title.gsub(/`(.*?)`/, "<code>\\1</code>")
	commit.message = commit.message.gsub(/`(.*?)`/, "<code>\\1</code>") unless commit.message.nil?

	# skip commits with repeated titles
	next if commits.map(&:title).include? commit.title

	# bold sections in the commit message (format: "[section]")
	commit.message = commit.message.gsub(/\[(.*)\]/, "<b>\[\\1\]</b>") unless commit.message.nil?

	# if the first line of the commit message is a newline, remove it
	commit.message = commit.message.slice(0, 1) == "\n" ? commit.message.slice(1, commit.message.length) : commit.message unless commit.message.nil?
	# ↑ esta es de las líneas más incomprensibles que he escrito en mi vida.

	commits << commit
end

# link each version to its deployment, resolving only the ones not yet stored
deployments = JSON.parse(File.read($DEPLOYMENTS_PATH))
resolved = commits.map(&:hash).reject { |hash| deployments.key?(hash) }.to_h { |hash| [hash, fetch_deployment(hash)] }.compact
File.write($DEPLOYMENTS_PATH, JSON.pretty_generate(resolved.merge(deployments)) + "\n") unless resolved.empty?
commits.each { |commit| commit.url = deployments[commit.hash] || resolved[commit.hash] }

# output json to file
File.open("src/content/data/changelog.json", "w") do |f|
	f.write(JSON.pretty_generate(commits))
end

log("processed changelog in #{Time.now - start} seconds")
